// 로드아웃(장비구성) 화면 보유 항목·순서 자동 스캐너 (단일 패스).
//
// 헬다이버즈 2의 장비(방어구/주무기/보조무기/투척무기) 및 스트라타젬 선택 화면은
// 모든 카테고리가 하나의 세로 목록으로 이어져 있으므로, 탭(C)마다 반복 순회하지 않고
// 아래(S)로 단 1사이클만 훑으면 전체 보유 목록과 정확한 순서를 훨씬 빠르게 얻을 수 있다.
//
//   1) C → Z 로 현재 탭 0행 리셋 + 스크롤 밖 커서를 화면 안으로 복귀
//   2) 노란 선택 테두리 열 감지(CURSOR_COL)로 현재 열 판별 후 A 로 0열 정렬
//   3) 각 행의 0..cols-1 열을 순회하며 OCR로 (탭명, 이름)과 실제 위치를 1회만 기록
//   4) 시작했던 0열 항목으로 돌아오면(래핑) 또는 아래 경계에서 멈추면 즉시 종료

const MAX_ROWS = 60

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

// 현재 열린 선택 패널 전체를 1사이클로 스캔.
// 반환: { cols, tabs: string[], items: { [tabLabel]: string[] }, flat: string[], aborted: boolean }
export async function scanCurrentLoadoutPanel({
  mode,               // 'equip3' | 'equip2' | 'stratagem4'
  cols,               // 3 | 2 | 4
  tabKind,            // 'equip' | 'stratagem'
  candidates,         // 매칭 대상 이름 목록 (장비: 한국어명, 스트라타젬: 한글명)
  mapName = (n) => n, // 저장 이름 변환 (스트라타젬: 한글 → 영문 카탈로그명)
  canonicalTabs = null, // 정식 탭 순서 (예: ['attack','supply','defense']). 주어지면 TAB_NAME OCR 오인식/시작 탭 어긋남을 원천 차단.
  tabOfItem = null,     // Map<itemName, tabKey> — 정식 탭 매핑.
  tap,
  sleep,
  ocrItem,
  ocrCol,
  ocrTab,
  shouldStop = () => false,
  onProgress = () => {},
  onLog = () => {},
  settleMs = 200,
}) {
  const tabs = []
  const itemsByTab = {}
  const flat = []
  const rawSequence = [] // [{ tabLabel, value, isReal }] — 단일 패스 순서 보존
  const seen = new Set()
  let startName0 = null  // 첫 인식 행의 0열 항목 (수직 래핑 종료 기준)
  let prevName0 = null   // 직전 행의 0열 항목 (하단 경계 정지 종료 기준)
  let b01SeenCount = 0
  let consecutiveMisses = 0
  let lastTabLabel = ''
  let aborted = false
  let stopReason = 'max-rows'
  let dummyCount = 0

  const useCanonical = Array.isArray(canonicalTabs) && canonicalTabs.length > 0 && tabOfItem instanceof Map
  const pushToTab = (tabLabel, value, isReal) => {
    rawSequence.push({ tabLabel: tabLabel || lastTabLabel || 'default', value, isReal })
    if (isReal) flat.push(value)
    else dummyCount++
  }

  onLog('INFO', 'scan start', { mode, cols, tabKind, useCanonical, settleMs, candidates: candidates?.length || 0 })

  // 1) C → Z로 현재 탭 0행으로 리셋 (스크롤 밖 커서도 화면 안으로 불러옴).
  await tap('tabNext')
  await sleep(settleMs + 80)
  await tap('tabPrev')
  await sleep(settleMs + 80)

  // 2) 노란 테두리로 열 확인 후 0열 정렬.
  const colZeroOk = await ensureColZero({ mode, cols, tap, sleep, ocrCol, settleMs })
  onLog('INFO', 'ensureColZero', { ok: colZeroOk })

  // 3) 전체 세로 목록을 단 1사이클만 순회.
  for (let r = 0; r < MAX_ROWS; r++) {
    if (shouldStop()) { aborted = true; stopReason = 'aborted-top'; break }

    const tabRaw = useCanonical ? '' : ((await ocrTab?.(tabKind)) || '')
    const tabLabel = tabRaw || lastTabLabel || 'default'
    if (tabRaw) lastTabLabel = tabRaw

    const name0Raw = await readItemWithRetry(ocrItem, candidates, sleep)
    if (!name0Raw) {
      consecutiveMisses++
      onLog('WARN', 'col0 ocr null', { r, consecutiveMisses })
      if (consecutiveMisses >= 3) { stopReason = 'consecutive-misses'; break }
      await tap('down')
      await sleep(settleMs)
      continue
    }
    consecutiveMisses = 0

    const name0 = mapName(name0Raw)
    if (seen.has(name0)) {
      // B-01 전술은 동일 이름 변형이 4칸(1+3 더미) 연속될 수 있으므로 최대 4칸까지 더미로 유지하며 계속 진행.
      if (name0 === 'B-01 전술' && b01SeenCount < 4) {
        b01SeenCount++
        onLog('INFO', 'cell', { r, c: 0, raw: name0Raw, mapped: name0, kind: 'b01-dummy', b01SeenCount })
        pushToTab(tabLabel, '__dummy__', false)
      } else if ((startName0 && name0 === startName0) || (prevName0 && name0 === prevName0)) {
        stopReason = name0 === startName0 ? 'wrap-to-start' : 'bottom-boundary'
        onLog('INFO', 'stop', { r, c: 0, raw: name0Raw, mapped: name0, stopReason, startName0, prevName0 })
        break // 수직 래핑(첫 행 복귀) 또는 아래 경계(동일 행 정지) → 1사이클 완료!
      } else {
        // 목록 중간의 미등록 신무기가 기존 이름과 오인식 매칭된 경우(예: AR-23L → AR-23C)
        // 스캔을 조기 종료하지 않고 더미 칸으로 유지한 채 다음 칸/행으로 계속 진행한다.
        onLog('WARN', 'cell', { r, c: 0, raw: name0Raw, mapped: name0, kind: 'mid-list-dup-dummy' })
        pushToTab(tabLabel, '__dummy__', false)
      }
    } else {
      if (startName0 === null) startName0 = name0
      prevName0 = name0
      if (name0 === 'B-01 전술') b01SeenCount++
      seen.add(name0)
      onLog('INFO', 'cell', { r, c: 0, raw: name0Raw, mapped: name0, kind: 'real', count: flat.length + 1 })
      pushToTab(tabLabel, name0, true)
    }

    let curCol = 0
    for (let c = 1; c < cols; c++) {
      if (shouldStop()) { aborted = true; stopReason = 'aborted-col'; break }
      await tap('right')
      await sleep(settleMs)

      const detCol = await ocrCol(mode)
      if (detCol !== null && detCol !== c) {
        // 불완전 행 끝: 벽에 막혔거나 0열로 래핑됨.
        onLog('INFO', 'row-end', { r, expectedCol: c, detCol })
        curCol = detCol
        break
      }
      curCol = c

      const nmRaw = await readItemWithRetry(ocrItem, candidates, sleep)
      if (!nmRaw) {
        onLog('WARN', 'cell', { r, c, detCol, kind: 'ocr-null-dummy' })
        pushToTab(tabLabel, '__dummy__', false)
        continue
      }
      const nm = mapName(nmRaw)
      if (seen.has(nm)) {
        // 노란 테두리는 옆 칸(c)으로 실제 이동했는데 이름이 동일 → 변형 더미 칸(예: B-01 전술).
        if (nm === 'B-01 전술') b01SeenCount++
        onLog('WARN', 'cell', { r, c, detCol, raw: nmRaw, mapped: nm, kind: nm === 'B-01 전술' ? 'b01-dummy' : 'dup-dummy' })
        pushToTab(tabLabel, '__dummy__', false)
      } else {
        if (nm === 'B-01 전술') b01SeenCount++
        seen.add(nm)
        onLog('INFO', 'cell', { r, c, detCol, raw: nmRaw, mapped: nm, kind: 'real', count: flat.length + 1 })
        pushToTab(tabLabel, nm, true)
      }
    }

    if (aborted) break

    // 0열로 복귀한 뒤 아래로 이동 (불완전 행 스냅 꼬임 방지).
    // 3열/4열에서 curCol >= 2 이면 D 1번으로 같은 행 0열 래핑 (A 반복 대비 시간 단축).
    if (curCol >= 2) {
      if (shouldStop()) { aborted = true; stopReason = 'aborted-wrap'; break }
      await tap('right')
      await sleep(settleMs)
      let wrappedCol = await ocrCol(mode)
      if (wrappedCol === null) {
        await sleep(80)
        wrappedCol = await ocrCol(mode)
      }
      onLog('INFO', 'right-wrap', { r, fromCol: curCol, wrappedCol })
      if (wrappedCol === 0) {
        curCol = 0
      } else if (wrappedCol !== null) {
        curCol = wrappedCol
      }
    }
    while (curCol > 0) {
      if (shouldStop()) { aborted = true; stopReason = 'aborted-left'; break }
      await tap('left')
      await sleep(settleMs)
      curCol--
    }
    if (aborted) break

    onProgress({ tab: tabLabel, row: r, count: flat.length })

    await tap('down')
    await sleep(settleMs)
  }

  if (useCanonical) {
    // 정식 탭 매핑으로 재그룹화: OCR 탭 오인식("급T"/"급1") 및 중간 탭에서 시작했을 때의 순서 뒤집힘을 완벽 차단.
    const grouped = new Map()
    for (const t of canonicalTabs) grouped.set(t, [])
    let lastCanonTab = canonicalTabs[0]
    for (const entry of rawSequence) {
      if (entry.isReal) {
        const t = tabOfItem.get(entry.value) || lastCanonTab
        lastCanonTab = t
        if (!grouped.has(t)) grouped.set(t, [])
        grouped.get(t).push(entry.value)
      } else {
        // 더미 칸(예: B-01 전술 변형)은 직전 실제 항목이 속한 탭에 붙인다.
        if (!grouped.has(lastCanonTab)) grouped.set(lastCanonTab, [])
        grouped.get(lastCanonTab).push(entry.value)
      }
    }
    for (const t of grouped.keys()) {
      const list = grouped.get(t)
      if (list && list.length > 0) {
        tabs.push(t)
        itemsByTab[t] = list
      }
    }
  } else {
    for (const entry of rawSequence) {
      const key = entry.tabLabel || 'default'
      if (!itemsByTab[key]) {
        tabs.push(key)
        itemsByTab[key] = []
      }
      itemsByTab[key].push(entry.value)
    }
  }

  onLog('INFO', 'scan done', {
    aborted,
    stopReason,
    flatCount: flat.length,
    dummyCount,
    tabs: tabs.map((t) => ({ tab: t, len: itemsByTab[t].length })),
  })

  return { cols, tabs, items: itemsByTab, flat, aborted, stopReason }
}
