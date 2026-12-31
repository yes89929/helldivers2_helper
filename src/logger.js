// 앱 진단용 파일 로거 (외부 의존성 없음).
// %APPDATA%/helldivers2_helper/logs/hd2-helper-YYYY-MM-DD.log 에 기록한다.
// main 프로세스 전용 모듈이므로 src/ 에 위치한다(CLAUDE.md: utils/**는 패키징에서 제외).

import fs from 'node:fs'
import path from 'node:path'

let logDir = ''
let maxFiles = 7
let maxBytes = 5 * 1024 * 1024 // 파일당 5MB 초과 시 롤링
let currentDateStr = ''
let globalHooksInstalled = false

const pad2 = (n) => String(n).padStart(2, '0')
const pad3 = (n) => String(n).padStart(3, '0')

function formatLocalDate(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function formatLocalTimestamp(d) {
  return `${formatLocalDate(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`
}

function serializeMeta(meta) {
  if (meta === undefined || meta === null) return ''
  if (meta instanceof Error) {
    return meta.stack || meta.message || String(meta)
  }
  try {
    return JSON.stringify(meta)
  } catch {
    return String(meta)
  }
}

function pruneOldLogs() {
  if (!logDir) return
  try {
    const entries = fs.readdirSync(logDir)
      .filter((f) => f.startsWith('hd2-helper-') && f.endsWith('.log'))
      .map((f) => {
        const full = path.join(logDir, f)
        let mtime = 0
        try { mtime = fs.statSync(full).mtimeMs } catch {}
        return { f, full, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
    for (let i = maxFiles; i < entries.length; i++) {
      try { fs.unlinkSync(entries[i].full) } catch {}
    }
  } catch {}
}

function rotateIfNeeded(filePath) {
  try {
    if (!fs.existsSync(filePath)) return
    const stat = fs.statSync(filePath)
    if (stat.size < maxBytes) return
    const backup = filePath.replace(/\.log$/, `-${Date.now()}.log`)
    fs.renameSync(filePath, backup)
    pruneOldLogs()
  } catch {}
}

export function initLogger(dir, opts = {}) {
  logDir = dir || ''
  if (opts.maxFiles) maxFiles = opts.maxFiles
  if (opts.maxBytes) maxBytes = opts.maxBytes
  if (!logDir) return ''
  try {
    fs.mkdirSync(logDir, { recursive: true })
    pruneOldLogs()
  } catch {}
  currentDateStr = formatLocalDate(new Date())
  return getLogFilePath()
}

export function getLogDir() {
  return logDir
}

export function getLogFilePath(d = new Date()) {
  if (!logDir) return ''
  return path.join(logDir, `hd2-helper-${formatLocalDate(d)}.log`)
}

function writeLog(level, scope, message, meta) {
  if (!logDir) return
  const now = new Date()
  const dateStr = formatLocalDate(now)
  const filePath = getLogFilePath(now)
  if (dateStr !== currentDateStr) {
    currentDateStr = dateStr
    pruneOldLogs()
  }
  rotateIfNeeded(filePath)
  const tag = scope ? `[${scope}] ` : ''
  const metaStr = meta !== undefined ? ` ${serializeMeta(meta)}` : ''
  const line = `[${formatLocalTimestamp(now)}] [${level}] ${tag}${message}${metaStr}\n`
  try {
    fs.appendFileSync(filePath, line, 'utf8')
  } catch {}
}

export const logInfo = (scope, message, meta) => writeLog('INFO', scope, message, meta)
export const logWarn = (scope, message, meta) => writeLog('WARN', scope, message, meta)
export const logError = (scope, message, meta) => writeLog('ERROR', scope, message, meta)
export const logDebug = (scope, message, meta) => writeLog('DEBUG', scope, message, meta)

export function installGlobalErrorHooks() {
  if (globalHooksInstalled) return
  globalHooksInstalled = true
  process.on('uncaughtException', (err) => {
    logError('FATAL', 'uncaughtException', err)
  })
  process.on('unhandledRejection', (reason) => {
    logError('FATAL', 'unhandledRejection', reason)
  })
}
