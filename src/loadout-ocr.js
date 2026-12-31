// 장비 자동 장착용 OCR 브리지.
// Windows.Media.Ocr 기반 C# 헬퍼(ocr/hd2-ocr-helper.exe)를 persistent 프로세스로 띄우고,
// stdin 한 줄(탭 구분 후보 이름) → stdout 한 줄(매칭 이름)로 통신한다.
// 헬퍼는 자체적으로 게임 화면을 캡처/전처리/OCR/매칭한다(레퍼런스 MatchItemFromScreen 포팅).

import { spawn } from 'node:child_process'

let proc = null
let readyPromise = null
let readyResolve = null
let buffer = ''
let engine = null // 'ONEOCR' | 'WINMEDIA' | null
let ocrLog = () => {}
const queue = [] // [{ resolve, timer }]

export function setOcrLogger(fn) {
  ocrLog = typeof fn === 'function' ? fn : () => {}
}

const CALL_TIMEOUT_MS = 6000

// 헬퍼를 (필요 시) 시작하고, READY 신호를 기다리는 Promise를 돌려준다.
export function startOcrHelper(exePath, oneocrDir) {
  if (proc) return readyPromise
  readyPromise = new Promise((resolve) => { readyResolve = resolve })
  ocrLog('INFO', 'OCR helper starting', { exePath, oneocrDir: oneocrDir || '' })
  try {
    proc = spawn(exePath, [oneocrDir || ''], { windowsHide: true })
  } catch (e) {
    ocrLog('ERROR', 'OCR helper spawn failed', e?.message || String(e))
    proc = null
    readyResolve?.(false)
    return readyPromise
  }
  if (proc.stderr) {
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (chunk) => {
      const msg = String(chunk).trim()
      if (msg) ocrLog('WARN', 'OCR helper stderr', msg)
    })
  }
  proc.stdout.setEncoding('utf8')
  proc.stdout.on('data', (chunk) => {
    buffer += chunk
    let idx
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '')
      buffer = buffer.slice(idx + 1)
      if (readyResolve) {
        // 첫 줄: "READY ONEOCR" / "READY WINMEDIA" / "NO_OCR"
        const parts = line.split(' ')
        if (parts[0] === 'READY') {
          engine = parts[1] || 'WINMEDIA'
          ocrLog('INFO', 'OCR helper ready', { engine })
          readyResolve(true)
        } else {
          engine = null
          ocrLog('ERROR', 'OCR helper unavailable', { line })
          readyResolve(false)
        }
        readyResolve = null
        continue
      }
      const job = queue.shift()
      if (job) {
        clearTimeout(job.timer)
        job.resolve(line.length ? line : null)
      }
    }
  })
  const cleanup = (code, signal) => {
    ocrLog('WARN', 'OCR helper exited', { code: code ?? null, signal: signal ?? null, pending: queue.length })
    proc = null
    engine = null
    if (readyResolve) { readyResolve(false); readyResolve = null }
    while (queue.length) { const j = queue.shift(); clearTimeout(j.timer); j.resolve(null) }
    buffer = ''
  }
  proc.on('exit', cleanup)
  proc.on('error', (err) => {
    ocrLog('ERROR', 'OCR helper process error', err?.message || String(err))
    cleanup(null, null)
  })
  proc.stdin.on('error', () => {})
  return readyPromise
}

export function stopOcrHelper() {
  if (proc) {
    try { proc.stdin.end() } catch {}
    try { proc.kill() } catch {}
    proc = null
  }
}

// 현재 헬퍼에 한 줄 명령을 보내고 한 줄 응답을 받는다.
function sendOcrCommand(payload, timeoutMs = CALL_TIMEOUT_MS) {
  return new Promise((resolve) => {
    if (!proc || !proc.stdin || !proc.stdin.writable) { resolve(null); return }
    const timer = setTimeout(() => {
      const i = queue.findIndex((j) => j.timer === timer)
      if (i !== -1) queue.splice(i, 1)
      ocrLog('WARN', 'OCR command timeout', { cmd: String(payload).split('\t')[0].slice(0, 32), timeoutMs })
      resolve(null)
    }, timeoutMs)
    queue.push({ resolve, timer })
    try {
      proc.stdin.write(payload + '\n')
    } catch (e) {
      clearTimeout(timer)
      const i = queue.findIndex((j) => j.timer === timer)
      if (i !== -1) queue.splice(i, 1)
      resolve(null)
    }
  })
}

// 현재 장착된 항목 이름을 OCR로 인식. 실패/타임아웃 시 null.
export function ocrCurrentItem(candidates) {
  return sendOcrCommand((candidates || []).join('\t'))
}

// 스트라타젬 선택 화면에서 현재 선택된 스트라타젬 한글 이름을 OCR로 인식.
export function ocrStratagemItem(candidates) {
  return sendOcrCommand('STRATAGEM_ITEM\t' + (candidates || []).join('\t'))
}

// 현재 선택된 탭 헤더 텍스트(Z [탭명] C). kind: 'equip' | 'stratagem'
export function ocrTabName(kind = 'equip') {
  return sendOcrCommand('TAB_NAME\t' + kind)
}

// 격자에서 노란 선택 테두리가 있는 열(0..cols-1) 감지. mode: 'equip3' | 'equip2' | 'stratagem4'
export async function ocrCursorCol(mode) {
  const res = await sendOcrCommand('CURSOR_COL\t' + mode)
  if (res === null || res === '') return null
  const n = parseInt(res, 10)
  return Number.isNaN(n) ? null : n
}

// 잼 메뉴의 쿨다운을 OCR로 인식. names=인게임 한글 잼 이름들.
// 반환: [{ name(한글), remainMs }]. 실패/타임아웃 시 [].
export function ocrCooldowns(names) {
  return sendOcrCommand('COOLDOWNS\t' + (names || []).join('\t')).then((line) => {
    if (!line) return []
    const rows = []
    for (const part of String(line).split('|')) {
      const eq = part.lastIndexOf('=')
      if (eq <= 0) continue
      const name = part.slice(0, eq).trim()
      const sec = parseInt(part.slice(eq + 1), 10)
      if (name && !Number.isNaN(sec)) rows.push({ name, remainMs: sec * 1000 })
    }
    return rows
  })
}

export function isOcrRunning() {
  return !!proc
}

// 현재 헬퍼가 초기화한 엔진: 'ONEOCR' | 'WINMEDIA' | null(미기동/실패)
export function getEngine() {
  return engine
}
