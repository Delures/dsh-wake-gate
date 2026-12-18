// Build index.js from src/index.ts with no external dependencies.
// Uses the built-in Node 24 stripTypeScriptTypes (the source uses erasable syntax only).
// Run: node scripts/build.mjs
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripTypeScriptTypes } from 'node:module'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(root, 'src', 'index.ts'), 'utf8')
const stripped = stripTypeScriptTypes(source, { mode: 'strip', sourceUrl: 'dsh-wake-gate/src/index.ts' })
const header = '// Generated from src/index.ts by scripts/build.mjs. Edit the source, then rebuild.\n'
writeFileSync(join(root, 'index.js'), header + stripped, 'utf8')
console.log('built index.js', Buffer.byteLength(stripped, 'utf8'), 'bytes')
