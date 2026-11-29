/** A check's remedy: a safe local fix (`describe` is its `--dry-run` text) or the manual
 * action for a problem that is never auto-fixed. Only ✗/⚠ checks carry one.
 * @typedef {{ describe: string, apply: () => void|Promise<void> } | { manual: string }} Fix */
/** @typedef {{ ok: boolean, warn?: boolean, info?: boolean, label: string, note?: string, fix?: Fix }} Check */
/** A detector's problem (`info`: a ✓-side note, never a problem). @typedef {{ level: 'fail'|'warn'|'info', label: string, note?: string, fix?: Fix }} Finding */
/** The child-process seam for the two fixers that shell out (tests inject a recorder).
 * @typedef {(cmd: string, args: string[], opts: {cwd?: string, stdio?: any, env?: Record<string, string>, timeout?: number, encoding?: BufferEncoding}) => { status: number|null, stdout?: string|Buffer }} Spawner */

export {};
