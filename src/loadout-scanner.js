// 로드아웃(장비구성) 화면 보유 항목·순서 자동 스캐너.
//
// 사용자가 장비(방어구/주무기/보조무기/투척무기) 또는 스트라타젬 선택 화면을 연 상태에서
// 단축키를 누르면,
//   1) 탭 갔다 오기(C→Z)로 0행 리셋 + 커서를 화면 안으로 복귀
//   2) 노란 선택 테두리 열 감지(CURSOR_COL)로 현재 열을 판별하고 A로 0열 정렬
//   3) 각 행의 0..cols-1 열을 순회하며 OCR로 이름과 실제 위치를 기록
//   4) 탭이 처음 시작한 (탭명, 첫 항목)으로 돌아올 때까지 반복
// 결과를 반환하면 메인 프로세스가 user.settings.scanned-grid.json 에 저장하고
// 자동 장착 엔진이 하드코딩 격자 대신 실측 순서를 우선 사용한다.

const MAX_TABS = 12
const MAX_ROWS = 40

async function readItemWithRetry(ocrItem, candidates, sleep, retries = 2) {
  for (let i = 0; i <= retries; i++) {
    const nm = await ocrItem(candidates)
    if (nm) return nm
    if (i < retries) await sleep(120)
  }
  return null
}

async function ensureColZero({ mode, cols, tap, sleep, ocrCol, settleMs }) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const col = await ocrCol(mode)
    if (col === null) return false
    if (col === 0) return true
    const steps = Math.min(col, cols - 1)
    for (let i = 0; i < steps; i++) {
      await tap('left')
      await sleep(settleMs)
    }
  }
  return (await ocrCol(mode)) === 0
}

// 현재 열린 선택 패널 전체를 스캔.
// 반환: { cols, tabs: string[], items: { [tabLabel]: string[] }, flat: string[], aborted: boolean }
export async function scanCurrentLoadoutPanel({
  mode,           // 'equip3' | 'equip2' | 'stratagem4'
  cols,           // 3 | 2 | 4
  tabKind,        // 'equip' | 'stratagem'
  candidates,     // 매칭 대상 이름 목록 (장비: 한국어명, 스트라타젬: 한글명)
  mapName = (n) => n, // 저장 이름 변환 (스트라타젬: 한글 → 영문 카탈로그명)
  tap,
  sleep,
  ocrItem,
  ocrCol,
  ocrTab,
  shouldStop = () => false,
  onProgress = () => {},
  settleMs = 200,
}) {
  const tabs = []
  const itemsByTab = {}
  const flat = []
  const seenTabKeys = new Set()
  let startTabKey = null
  let aborted = false

  // 1) C → Z로 현재 탭 0행으로 리셋 (스크롤 밖 커서도 화면 안으로 불러옴).
  await tap('tabNext')
  await sleep(settleMs + 80)
  await tap('tabPrev')
  await sleep(settleMs + 80)

  for (let t = 0; t < MAX_TABS; t++) {
    if (shouldStop()) { aborted = true; break }

    // 2) 매 탭 시작 시 노란 테두리로 열 확인 후 0열 정렬.
    await ensureColZero({ mode, cols, tap, sleep, ocrCol, settleMs })

    const tabLabelRaw = (await ocrTab?.(tabKind)) || ''
    const firstRaw = await readItemWithRetry(ocrItem, candidates, sleep)
    if (!firstRaw) break

    const tabKey = `${tabLabelRaw}|${firstRaw}`
    if (startTabKey && tabKey === startTabKey) break
    if (!startTabKey) startTabKey = tabKey
    if (seenTabKeys.has(tabKey)) break
    seenTabKeys.add(tabKey)

    let tabLabel = tabLabelRaw || `tab${t}`
    if (itemsByTab[tabLabel]) tabLabel = `${tabLabel}_${t}`
    tabs.push(tabLabel)

    const seenInTab = new Set()
    const tabItems = []
    let b01SeenCount = 0

    for (let r = 0; r < MAX_ROWS; r++) {
      if (shouldStop()) { aborted = true; break }

      const name0Raw = r === 0 ? firstRaw : await readItemWithRetry(ocrItem, candidates, sleep)
      if (!name0Raw) break
      const name0 = mapName(name0Raw)
      if (seenInTab.has(name0)) {
        // B-01 전술은 동일 이름 변형이 4칸(1+3 더미) 연속될 수 있으므로 최대 4칸까지 더미로 유지하며 계속 진행.
        if (name0 === 'B-01 전술' && b01SeenCount < 4) {
          b01SeenCount++
          tabItems.push('__dummy__')
        } else {
          break // 아래 경계(동일 행) 또는 수직 래핑(첫 행 복귀) → 탭 종료.
        }
      } else {
        if (name0 === 'B-01 전술') b01SeenCount++
        seenInTab.add(name0)
        tabItems.push(name0)
        flat.push(name0)
      }

      let curCol = 0
      for (let c = 1; c < cols; c++) {
        if (shouldStop()) { aborted = true; break }
        await tap('right')
        await sleep(settleMs)

        const detCol = await ocrCol(mode)
        if (detCol !== null && detCol !== c) {
          // 불완전 행 끝: 벽에 막혔거나 0열로 래핑됨.
          curCol = detCol
          break
        }
        curCol = c

        const nmRaw = await readItemWithRetry(ocrItem, candidates, sleep)
        if (!nmRaw) {
          tabItems.push('__dummy__')
          continue
        }
        const nm = mapName(nmRaw)
        if (seenInTab.has(nm)) {
          // 노란 테두리는 옆 칸(c)으로 실제 이동했는데 이름이 동일 → 변형 더미 칸(예: B-01 전술).
          if (nm === 'B-01 전술') b01SeenCount++
          tabItems.push('__dummy__')
        } else {
          if (nm === 'B-01 전술') b01SeenCount++
          seenInTab.add(nm)
          tabItems.push(nm)
          flat.push(nm)
        }
      }

      if (aborted) break

      // 0열로 정확히 복귀한 뒤 아래로 이동 (불완전 행 스냅 꼬임 방지).
      while (curCol > 0) {
        if (shouldStop()) { aborted = true; break }
        await tap('left')
        await sleep(settleMs)
        curCol--
      }
      if (aborted) break

      onProgress({ tab: tabLabel, row: r, count: flat.length })

      await tap('down')
      await sleep(settleMs)
    }

    itemsByTab[tabLabel] = tabItems
    if (aborted) break

    // 다음 탭으로 이동.
    await tap('tabNext')
    await sleep(settleMs + 80)
  }

  return { cols, tabs, items: itemsByTab, flat, aborted }
}
