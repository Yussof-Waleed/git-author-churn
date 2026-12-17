#!/usr/bin/env bun

/**
 * Author insertions and deletions for any git repository.
 *
 * Usage:
 *   git-author-churn
 *   git-author-churn --last 90d
 *   git-author-churn --since 2026-04-01 --until 2026-12-17
 *   git-author-churn --format html --out churn.html
 *   git-author-churn --customfiles .md,.json
 *   git-author-churn --me someone@example.com
 *
 * Counts non-merge commits by author date. Same-email names are merged, and
 * `.mailmap` is applied. Nothing is highlighted unless `--me` is passed.
 */

import { spawnSync } from 'node:child_process'
import { readSync, writeFileSync } from 'node:fs'

type LineStats = {
	commits: Set<string>
	insertions: number
	deletions: number
}

type SliceKey = 'all' | 'app' | 'tests'

type FileMode = 'default' | 'all' | 'code'

type OutputFormat = 'txt' | 'md' | 'html' | 'json'

type FileFilter = {
	suffixes: string[]
	excludeTests: boolean
	excludeLocales: boolean
}

type MenuChoice = {
	label: string
	suffixes: string[]
	excludeTests?: boolean
	excludeLocales?: boolean
}

type AuthorStats = {
	email: string
	nameCounts: Map<string, number>
	all: LineStats
	app: LineStats
	tests: LineStats
}

type CommitCursor = {
	hash: string
	name: string
	email: string
	month: string
	inRange: boolean
	nameRecorded: boolean
}

type Options = {
	since: string | undefined
	until: string | undefined
	fileMode: FileMode
	me: string | undefined
	format: OutputFormat
	out: string | undefined
	filter: FileFilter
}

type ChurnBucket = {
	insertions: number
	deletions: number
}

type Collected = {
	authors: AuthorStats[]
	directories: Map<string, ChurnBucket>
	languages: Map<string, ChurnBucket>
	months: Map<string, ChurnBucket>
}

type AuthorRow = {
	rank: number
	name: string
	email: string
	you?: true
	commits: number
	insertions: number
	deletions: number
	net: number
	insertShare: number
	churnShare: number
}

type SliceModel = {
	commits: number
	insertions: number
	deletions: number
	net: number
	authors: AuthorRow[]
}

type BucketRow = {
	name: string
	insertions: number
	deletions: number
	net: number
	churnShare: number
}

type MonthRow = {
	month: string
	insertions: number
	deletions: number
	net: number
}

type MeModel =
	| {
			email: string
			found: false
	  }
	| {
			email: string
			found: true
			name: string
			rankAll: string
			rankApp: string
			rankTests: string
			insertShare: number
			deletionShare: number
			churnShare: number
			appChurnShare: number
			testChurnShare: number
			ownAppShare: number
			ownTestShare: number
			all: { insertions: number; deletions: number }
			app: { insertions: number; deletions: number }
			tests: { insertions: number; deletions: number }
	  }

type ReportModel = {
	repo: string
	root: string
	since: string | null
	until: string
	fileMode: FileMode
	exclusions: FileFilter
	commits: number
	authorCount: number
	insertions: number
	deletions: number
	net: number
	testChurnShare: number
	concentration: {
		topAuthorShare: number
		top3Share: number
		authorsForHalf: number
		authorsForEighty: number
	}
	topAuthors: Record<SliceKey, AuthorRow[]>
	directories: BucketRow[]
	languages: BucketRow[]
	months: MonthRow[]
	slices: Record<SliceKey, SliceModel>
	me?: MeModel
}

const CODE_EXTENSIONS = new Set([
	'.ts',
	'.tsx',
	'.js',
	'.jsx',
	'.mjs',
	'.cjs',
	'.py',
	'.go',
	'.rb',
	'.java',
	'.kt',
	'.kts',
	'.rs',
	'.php',
	'.cs',
	'.c',
	'.cc',
	'.cpp',
	'.h',
	'.hpp',
	'.swift',
	'.scala',
	'.ex',
	'.exs',
	'.vue',
	'.svelte',
])
const JUNK_SEGMENTS = new Set(['node_modules', 'vendor', 'dist', 'build', 'coverage'])
const LOCKFILES = new Set([
	'package-lock.json',
	'bun.lock',
	'yarn.lock',
	'pnpm-lock.yaml',
	'cargo.lock',
	'gemfile.lock',
])
const TEST_SEGMENTS = new Set(['test', 'tests', '__tests__'])
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const LAST_PATTERN = /^(\d+)([dmy])?$/
const SLICE_TITLES: Record<SliceKey, string> = {
	all: 'All files (tests included)',
	app: 'Without tests',
	tests: 'Tests only',
}
const SLICE_KEYS = ['all', 'app', 'tests'] as const
const MENU_CHOICES: MenuChoice[] = [
	{ label: 'Markdown (.md .mdx .mdc)', suffixes: ['.md', '.mdx', '.mdc'] },
	{ label: 'JSON (.json)', suffixes: ['.json'] },
	{ label: 'YAML (.yml .yaml)', suffixes: ['.yml', '.yaml'] },
	{ label: 'SQL (.sql)', suffixes: ['.sql'] },
	{ label: 'Styles (.css .scss .less)', suffixes: ['.css', '.scss', '.less'] },
	{ label: 'Images (.svg .png .jpg .jpeg .gif .webp)', suffixes: ['.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp'] },
	{ label: 'Snapshots (.snap)', suffixes: ['.snap'] },
	{ label: 'Locales (locales/ or locale/)', suffixes: [], excludeLocales: true },
	{ label: 'Tests', suffixes: [], excludeTests: true },
]
const GLOSSARY: Array<{ term: string; meaning: string }> = [
	{
		term: 'Insertion / deletion',
		meaning:
			'Lines git numstat added or removed in non-merge commits whose author date is inside the window. Binary files are skipped.',
	},
	{ term: 'Net', meaning: 'Insertions minus deletions.' },
	{
		term: 'Churn',
		meaning:
			'Insertions plus deletions. It measures how much text changed, including lines that were later rewritten or deleted. It is not the number of lines that still exist.',
	},
	{ term: 'Insert share', meaning: "This author's insertions divided by all insertions in that table." },
	{ term: 'Churn share', meaning: "This author's churn divided by all churn in that table." },
	{
		term: 'Commit',
		meaning: 'A non-merge commit counts once for a table when it touches at least one counted file in that table.',
	},
	{
		term: 'Tests',
		meaning:
			'A path segment test, tests, or __tests__, or a filename matching *.test.*, *.spec.*, *_test.*, or test_*.*.',
	},
	{ term: 'Without tests', meaning: 'Counted files that are not tests.' },
	{
		term: 'Concentration',
		meaning:
			"Top author's churn share, top 3 combined share, and how many authors (largest first) reach 50% and 80% of churn.",
	},
	{ term: 'Directory', meaning: 'The first path segment. (root) is used when the file sits at the repo root.' },
	{
		term: 'Language',
		meaning: 'The file extension after rename paths like old => new are normalized to the new path.',
	},
]

let reportLines: string[] = []
let captureReport = false

const options = parseOptions(process.argv.slice(2))
const root = repoRoot()
const sinceMs = options.since === undefined ? undefined : startOfDay(options.since)
const untilMs = options.until === undefined ? Date.now() : endOfDay(options.until)

if (sinceMs !== undefined && sinceMs > untilMs) {
	process.stderr.write('--since must be on or before --until\n')
	process.exit(1)
}

const collected = collect(options, root, sinceMs, untilMs)
const report = buildReport(collected, options, root, untilMs)
const rendered = renderReport(report, options.format)

if (options.out === undefined) process.stdout.write(rendered)
else writeFileSync(options.out, rendered)

function parseOptions(argv: string[]): Options {
	let since: string | undefined
	let until: string | undefined
	let last: string | undefined
	let allFiles = false
	let codeOnly = false
	let json = false
	let format: OutputFormat | undefined
	let out: string | undefined
	let me: string | undefined
	let customList: string | undefined
	let customMenu = false

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index] ?? ''
		if (arg === '--help' || arg === '-h') {
			printHelp()
			process.exit(0)
		}
		if (arg === '--all-files') {
			allFiles = true
			continue
		}
		if (arg === '--code') {
			codeOnly = true
			continue
		}
		if (arg === '--json') {
			json = true
			continue
		}
		if (arg === '--format') {
			format = parseFormat(requireValue(argv, index, '--format'))
			index += 1
			continue
		}
		if (arg.startsWith('--format=')) {
			format = parseFormat(arg.slice('--format='.length))
			continue
		}
		if (arg === '--out') {
			out = requireValue(argv, index, '--out')
			index += 1
			continue
		}
		if (arg.startsWith('--out=')) {
			out = arg.slice('--out='.length)
			continue
		}
		if (arg === '--customfiles') {
			const next = argv[index + 1]
			if (next === undefined || next.startsWith('--')) customMenu = true
			else {
				customList = next
				index += 1
			}
			continue
		}
		if (arg.startsWith('--customfiles=')) {
			const value = arg.slice('--customfiles='.length)
			if (value.length === 0) customMenu = true
			else customList = value
			continue
		}
		if (arg === '--since') {
			since = requireValue(argv, index, '--since')
			index += 1
			continue
		}
		if (arg.startsWith('--since=')) {
			since = arg.slice('--since='.length)
			continue
		}
		if (arg === '--until') {
			until = requireValue(argv, index, '--until')
			index += 1
			continue
		}
		if (arg.startsWith('--until=')) {
			until = arg.slice('--until='.length)
			continue
		}
		if (arg === '--last') {
			last = requireValue(argv, index, '--last')
			index += 1
			continue
		}
		if (arg.startsWith('--last=')) {
			last = arg.slice('--last='.length)
			continue
		}
		if (arg === '--me') {
			me = requireValue(argv, index, '--me')
			index += 1
			continue
		}
		if (arg.startsWith('--me=')) {
			me = arg.slice('--me='.length)
			continue
		}
		process.stderr.write(`Unknown argument: ${arg}\n`)
		printHelp()
		process.exit(1)
	}

	if (since !== undefined && last !== undefined) {
		process.stderr.write('Use either --since or --last, not both\n')
		process.exit(1)
	}
	if (allFiles && codeOnly) {
		process.stderr.write('Use either --all-files or --code, not both\n')
		process.exit(1)
	}
	if (json && format !== undefined && format !== 'json') {
		process.stderr.write('Use either --json or --format, not both\n')
		process.exit(1)
	}
	if (since !== undefined) assertDate(since, '--since')
	if (until !== undefined) assertDate(until, '--until')
	if (last !== undefined) since = sinceFromLast(last)

	let fileMode: FileMode = 'default'
	if (allFiles) fileMode = 'all'
	if (codeOnly) fileMode = 'code'

	let filter = emptyFilter()
	if (customList !== undefined) filter = parseCustomList(customList)
	if (customMenu) filter = promptExclusions()

	let resolvedFormat: OutputFormat = 'txt'
	if (format !== undefined) resolvedFormat = format
	else if (json) resolvedFormat = 'json'

	return {
		since,
		until,
		fileMode,
		me: me?.toLowerCase(),
		format: resolvedFormat,
		out,
		filter,
	}
}

function parseFormat(value: string): OutputFormat {
	const format = value.toLowerCase()
	if (format === 'txt' || format === 'md' || format === 'html' || format === 'json') return format
	process.stderr.write('--format must be txt, md, html, or json\n')
	process.exit(1)
}

function emptyFilter(): FileFilter {
	return { suffixes: [], excludeTests: false, excludeLocales: false }
}

function parseCustomList(raw: string): FileFilter {
	const suffixes = new Set<string>()
	let excludeTests = false
	let excludeLocales = false
	for (const part of raw.split(',')) {
		const token = part.trim().toLowerCase()
		if (token.length === 0) continue
		if (token === 'tests' || token === 'test') {
			excludeTests = true
			continue
		}
		if (token === 'locales' || token === 'locale') {
			excludeLocales = true
			continue
		}
		suffixes.add(token.startsWith('.') ? token : `.${token}`)
	}
	return { suffixes: [...suffixes], excludeTests, excludeLocales }
}

function promptExclusions(): FileFilter {
	if (process.stdin.isTTY !== true) {
		process.stderr.write(
			'--customfiles needs a comma-separated list when stdin is not a terminal. Example: --customfiles .md,.json\n'
		)
		process.exit(1)
	}

	const selected = new Set<number>()
	let cursor = 0
	const stdin = process.stdin
	stdin.setRawMode(true)
	try {
		drawMenu(cursor, selected, true)
		let choosing = true
		while (choosing) {
			const key = readMenuKey()
			switch (key) {
				case '\u0003': {
					stdin.setRawMode(false)
					process.stderr.write('\n')
					process.exit(130)
					break
				}
				case '\r':
				case '\n': {
					choosing = false
					break
				}
				case ' ': {
					if (selected.has(cursor)) selected.delete(cursor)
					else selected.add(cursor)
					break
				}
				case '\u001b[A':
				case 'k': {
					cursor = cursor === 0 ? MENU_CHOICES.length - 1 : cursor - 1
					break
				}
				case '\u001b[B':
				case 'j': {
					cursor = cursor === MENU_CHOICES.length - 1 ? 0 : cursor + 1
					break
				}
				default: {
					break
				}
			}
			if (choosing) drawMenu(cursor, selected, false)
		}
	} finally {
		if (stdin.isTTY === true) stdin.setRawMode(false)
	}

	const filter = filterFromMenu(selected)
	process.stderr.write(`Excluding: ${exclusionLabel(filter)}\n`)
	return filter
}

function readMenuKey(): string {
	const buffer = Buffer.alloc(16)
	const count = readSync(0, buffer, 0, buffer.length, null)
	return buffer.toString('utf8', 0, count)
}

function drawMenu(cursor: number, selected: Set<number>, first: boolean): void {
	if (first === false) process.stderr.write(`\u001b[${MENU_CHOICES.length + 2}A`)
	process.stderr.write('Exclude file types. Up/down moves, space toggles, enter confirms.\u001b[K\n')
	for (const [index, choice] of MENU_CHOICES.entries()) {
		const box = selected.has(index) ? '[x]' : '[ ]'
		const pointer = index === cursor ? '>' : ' '
		process.stderr.write(`${pointer} ${box} ${choice.label}\u001b[K\n`)
	}
	process.stderr.write('Press enter to continue.\u001b[K\n')
}

function filterFromMenu(selected: Set<number>): FileFilter {
	const suffixes = new Set<string>()
	let excludeTests = false
	let excludeLocales = false
	for (const index of selected) {
		const choice = MENU_CHOICES[index]
		if (choice === undefined) continue
		for (const suffix of choice.suffixes) suffixes.add(suffix)
		if (choice.excludeTests === true) excludeTests = true
		if (choice.excludeLocales === true) excludeLocales = true
	}
	return { suffixes: [...suffixes], excludeTests, excludeLocales }
}

function exclusionLabel(filter: FileFilter): string {
	const parts = [...filter.suffixes]
	if (filter.excludeTests) parts.push('tests')
	if (filter.excludeLocales) parts.push('locales')
	if (parts.length === 0) return 'nothing'
	return parts.join(', ')
}

function requireValue(argv: string[], index: number, flag: string): string {
	const value = argv[index + 1]
	if (value === undefined || value.startsWith('--')) {
		process.stderr.write(`${flag} needs a value\n`)
		process.exit(1)
	}
	return value
}

function assertDate(value: string, flag: string): void {
	if (DATE_PATTERN.test(value)) return
	process.stderr.write(`${flag} must be YYYY-MM-DD, got ${value}\n`)
	process.exit(1)
}

function sinceFromLast(token: string): string {
	const match = LAST_PATTERN.exec(token.trim().toLowerCase())
	if (match === null) {
		process.stderr.write('--last must look like 90, 30d, 6m, or 1y\n')
		process.exit(1)
	}
	const amount = Number(match[1])
	const unit = match[2] ?? 'd'
	const date = new Date()
	if (unit === 'd') date.setDate(date.getDate() - amount)
	else if (unit === 'm') date.setMonth(date.getMonth() - amount)
	else date.setFullYear(date.getFullYear() - amount)
	return formatYmd(date)
}

function printHelp(): void {
	writeLine('Usage: git-author-churn [options]')
	writeLine('')
	writeLine('Options:')
	writeLine('  --since <YYYY-MM-DD>   Author-date start, inclusive (default: first commit)')
	writeLine('  --until <YYYY-MM-DD>   Author-date end, inclusive (default: now)')
	writeLine('  --last <n|Nd|Nm|Ny>    Window ending now. Examples: 90, 30d, 6m, 1y')
	writeLine('  --me <email>           Highlight this author. Off unless you pass it')
	writeLine('  --code                 Only common source extensions')
	writeLine('  --all-files            Include lockfiles and build output')
	writeLine('  --customfiles [list]   Exclude endings, or open a menu when the list is omitted')
	writeLine('  --format <kind>        txt, md, html, or json (default: txt)')
	writeLine('  --out <path>           Write the report to a file')
	writeLine('  --json                 Shortcut for --format json')
	writeLine('  --help                 Show this help')
}

function repoRoot(): string {
	const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' })
	const root = result.stdout.trim()
	if (result.status !== 0 || root.length === 0) {
		process.stderr.write('This directory is not inside a git repository.\n')
		process.exit(1)
	}
	return root
}

function startOfDay(isoDate: string): number {
	const time = Date.parse(`${isoDate}T00:00:00`)
	if (Number.isNaN(time)) {
		process.stderr.write(`Invalid date: ${isoDate}\n`)
		process.exit(1)
	}
	return time
}

function endOfDay(isoDate: string): number {
	const time = Date.parse(`${isoDate}T23:59:59.999`)
	if (Number.isNaN(time)) {
		process.stderr.write(`Invalid date: ${isoDate}\n`)
		process.exit(1)
	}
	return time
}

function shiftDate(isoDate: string, days: number): string {
	const [yearRaw, monthRaw, dayRaw] = isoDate.split('-')
	const date = new Date(Date.UTC(Number(yearRaw), Number(monthRaw) - 1, Number(dayRaw)))
	date.setUTCDate(date.getUTCDate() + days)
	return formatUtcYmd(date)
}

function collect(reportOptions: Options, rootPath: string, fromMs: number | undefined, toMs: number): Collected {
	const log = readGitLog(reportOptions, rootPath)
	const byEmail = new Map<string, AuthorStats>()
	const directories = new Map<string, ChurnBucket>()
	const languages = new Map<string, ChurnBucket>()
	const months = new Map<string, ChurnBucket>()
	let current: CommitCursor | undefined

	for (const line of log.split('\n')) {
		if (line.startsWith('COMMIT\t')) {
			current = parseCommit(line, fromMs, toMs)
			continue
		}
		if (current === undefined || !current.inRange || line.length === 0) continue
		addNumstatLine(
			byEmail,
			directories,
			languages,
			months,
			current,
			line,
			reportOptions.fileMode,
			reportOptions.filter
		)
	}

	return {
		authors: [...byEmail.values()],
		directories,
		languages,
		months,
	}
}

function readGitLog(reportOptions: Options, rootPath: string): string {
	const args = [
		'-C',
		rootPath,
		'log',
		'--use-mailmap',
		'--no-merges',
		'--pretty=format:COMMIT%x09%H%x09%an%x09%ae%x09%aI',
		'--numstat',
	]
	if (reportOptions.since !== undefined) args.push(`--since=${shiftDate(reportOptions.since, -2)}`)
	if (reportOptions.until !== undefined) args.push(`--until=${shiftDate(reportOptions.until, 2)}`)

	const result = spawnSync('git', args, {
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024,
	})
	if (result.status !== 0) {
		process.stderr.write(result.stderr || 'git log failed\n')
		process.exit(1)
	}
	return result.stdout
}

function parseCommit(line: string, fromMs: number | undefined, toMs: number): CommitCursor {
	const parts = line.split('\t')
	const hash = parts[1] ?? ''
	const authoredAtRaw = parts.at(-1) ?? ''
	const email = (parts.at(-2) ?? '').toLowerCase()
	const name = parts.slice(2, -2).join('\t').trim() || email || '(unknown)'
	const authoredAt = Date.parse(authoredAtRaw)
	const inRange = !Number.isNaN(authoredAt) && (fromMs === undefined || authoredAt >= fromMs) && authoredAt <= toMs

	return {
		hash,
		name,
		email: email || '(none)',
		month: inRange ? monthKey(authoredAt) : '',
		inRange,
		nameRecorded: false,
	}
}

function addNumstatLine(
	byEmail: Map<string, AuthorStats>,
	directories: Map<string, ChurnBucket>,
	languages: Map<string, ChurnBucket>,
	months: Map<string, ChurnBucket>,
	current: CommitCursor,
	line: string,
	fileMode: FileMode,
	filter: FileFilter
): void {
	const [addedRaw, deletedRaw, ...pathParts] = line.split('\t')
	if (addedRaw === undefined || deletedRaw === undefined || pathParts.length === 0) return
	if (addedRaw === '-' || deletedRaw === '-') return

	const insertions = Number(addedRaw)
	const deletions = Number(deletedRaw)
	if (!Number.isInteger(insertions) || !Number.isInteger(deletions)) return
	if (insertions === 0 && deletions === 0) return

	const filePath = normalizeGitPath(pathParts.join('\t'))
	if (includePath(filePath, fileMode, filter) === false) return

	const author = authorFor(byEmail, current)
	const testFile = isTestPath(filePath)
	addLines(author.all, current.hash, insertions, deletions)
	addLines(testFile ? author.tests : author.app, current.hash, insertions, deletions)
	addBucket(directories, directoryOf(filePath), insertions, deletions)
	addBucket(languages, extensionOf(filePath), insertions, deletions)
	addBucket(months, current.month, insertions, deletions)
}

function authorFor(byEmail: Map<string, AuthorStats>, current: CommitCursor): AuthorStats {
	const existing = byEmail.get(current.email)
	const author = existing ?? {
		email: current.email,
		nameCounts: new Map<string, number>(),
		all: emptyStats(),
		app: emptyStats(),
		tests: emptyStats(),
	}
	if (existing === undefined) byEmail.set(current.email, author)
	if (!current.nameRecorded) {
		author.nameCounts.set(current.name, (author.nameCounts.get(current.name) ?? 0) + 1)
		current.nameRecorded = true
	}
	return author
}

function emptyStats(): LineStats {
	return {
		commits: new Set<string>(),
		insertions: 0,
		deletions: 0,
	}
}

function addLines(stats: LineStats, hash: string, insertions: number, deletions: number): void {
	stats.commits.add(hash)
	stats.insertions += insertions
	stats.deletions += deletions
}

function addBucket(buckets: Map<string, ChurnBucket>, key: string, insertions: number, deletions: number): void {
	const existing = buckets.get(key)
	if (existing === undefined) {
		buckets.set(key, { insertions, deletions })
		return
	}
	existing.insertions += insertions
	existing.deletions += deletions
}

function normalizeGitPath(filePath: string): string {
	const arrow = filePath.indexOf(' => ')
	if (arrow === -1) return filePath
	const left = filePath.slice(0, arrow)
	const right = filePath.slice(arrow + 4)
	const brace = left.lastIndexOf('{')
	if (brace === -1 || !right.includes('}')) return right

	const close = right.indexOf('}')
	let prefix = left.slice(0, brace)
	const newMiddle = right.slice(0, close)
	const suffix = right.slice(close + 1)
	if (newMiddle.length === 0 && prefix.endsWith('/')) prefix = prefix.slice(0, -1)
	return `${prefix}${newMiddle}${suffix}`
}

function includePath(filePath: string, fileMode: FileMode, filter: FileFilter): boolean {
	if (fileMode !== 'all' && isJunk(filePath)) return false
	if (fileMode === 'code' && isCodeFile(filePath) === false) return false
	if (isCustomExcluded(filePath, filter)) return false
	return true
}

function isCustomExcluded(filePath: string, filter: FileFilter): boolean {
	if (filter.excludeTests && isTestPath(filePath)) return true
	if (filter.excludeLocales && isLocalePath(filePath)) return true
	const lower = filePath.toLowerCase()
	for (const suffix of filter.suffixes) {
		if (lower.endsWith(suffix)) return true
	}
	return false
}

function isLocalePath(filePath: string): boolean {
	const parts = filePath.split('/')
	for (const part of parts.slice(0, -1)) {
		const name = part.toLowerCase()
		if (name === 'locale' || name === 'locales') return true
	}
	return false
}

function isJunk(filePath: string): boolean {
	const parts = filePath.split('/')
	const base = (parts.at(-1) ?? filePath).toLowerCase()
	if (LOCKFILES.has(base)) return true
	if (base.endsWith('.min.js') || base.endsWith('.map')) return true
	for (const part of parts.slice(0, -1)) {
		if (JUNK_SEGMENTS.has(part.toLowerCase())) return true
	}
	return false
}

function isCodeFile(filePath: string): boolean {
	return CODE_EXTENSIONS.has(extensionOf(filePath))
}

function isTestPath(filePath: string): boolean {
	const parts = filePath.split('/')
	const fileName = (parts.at(-1) ?? filePath).toLowerCase()
	for (const part of parts.slice(0, -1)) {
		if (TEST_SEGMENTS.has(part.toLowerCase())) return true
	}
	if (fileName.includes('.test.') || fileName.includes('.spec.')) return true
	if (/_test\.[^.]+$/.test(fileName)) return true
	return /^test_.+\./.test(fileName)
}

function directoryOf(filePath: string): string {
	const slash = filePath.indexOf('/')
	if (slash === -1) return '(root)'
	return filePath.slice(0, slash)
}

function extensionOf(filePath: string): string {
	const base = filePath.slice(filePath.lastIndexOf('/') + 1)
	const dot = base.lastIndexOf('.')
	if (dot <= 0) return '(none)'
	return base.slice(dot).toLowerCase()
}

function buildReport(collected: Collected, reportOptions: Options, rootPath: string, toMs: number): ReportModel {
	const teamAll = sumSlice(collected.authors, 'all')
	const teamTests = sumSlice(collected.authors, 'tests')
	const allChurn = absoluteChurn(teamAll)
	const slices = {
		all: sliceModel(collected.authors, 'all', reportOptions.me),
		app: sliceModel(collected.authors, 'app', reportOptions.me),
		tests: sliceModel(collected.authors, 'tests', reportOptions.me),
	}
	const report: ReportModel = {
		repo: baseName(rootPath),
		root: rootPath,
		since: reportOptions.since ?? null,
		until: reportOptions.until ?? formatInstant(toMs),
		fileMode: reportOptions.fileMode,
		exclusions: reportOptions.filter,
		commits: teamAll.commits.size,
		authorCount: slices.all.authors.length,
		insertions: teamAll.insertions,
		deletions: teamAll.deletions,
		net: teamAll.insertions - teamAll.deletions,
		testChurnShare: percentNumber(absoluteChurn(teamTests), allChurn),
		concentration: {
			topAuthorShare: topShare(collected.authors, 1, allChurn),
			top3Share: topShare(collected.authors, 3, allChurn),
			authorsForHalf: authorsToCover(collected.authors, 0.5, allChurn),
			authorsForEighty: authorsToCover(collected.authors, 0.8, allChurn),
		},
		topAuthors: {
			all: slices.all.authors.slice(0, 5),
			app: slices.app.authors.slice(0, 5),
			tests: slices.tests.authors.slice(0, 5),
		},
		directories: bucketRows(collected.directories, allChurn).slice(0, 8),
		languages: bucketRows(collected.languages, allChurn),
		months: monthRows(collected.months),
		slices,
	}
	if (reportOptions.me !== undefined) report.me = meModel(collected.authors, reportOptions.me)
	return report
}

function sliceModel(authorList: AuthorStats[], slice: SliceKey, me: string | undefined): SliceModel {
	const team = sumSlice(authorList, slice)
	const teamChurn = absoluteChurn(team)
	return {
		commits: team.commits.size,
		insertions: team.insertions,
		deletions: team.deletions,
		net: team.insertions - team.deletions,
		authors: ranked(authorList, slice).map((author, index) => {
			const stats = author[slice]
			const row: AuthorRow = {
				rank: index + 1,
				name: displayName(author),
				email: author.email,
				commits: stats.commits.size,
				insertions: stats.insertions,
				deletions: stats.deletions,
				net: stats.insertions - stats.deletions,
				insertShare: percentNumber(stats.insertions, team.insertions),
				churnShare: percentNumber(absoluteChurn(stats), teamChurn),
			}
			if (me !== undefined && author.email === me) row.you = true
			return row
		}),
	}
}

function bucketRows(buckets: Map<string, ChurnBucket>, totalChurn: number): BucketRow[] {
	const rows: BucketRow[] = []
	for (const [name, bucket] of buckets) {
		const churn = bucket.insertions + bucket.deletions
		if (churn === 0) continue
		rows.push({
			name,
			insertions: bucket.insertions,
			deletions: bucket.deletions,
			net: bucket.insertions - bucket.deletions,
			churnShare: percentNumber(churn, totalChurn),
		})
	}
	rows.sort((left, right) => {
		const delta = right.insertions + right.deletions - (left.insertions + left.deletions)
		if (delta !== 0) return delta
		return left.name.localeCompare(right.name)
	})
	return rows
}

function monthRows(months: Map<string, ChurnBucket>): MonthRow[] {
	const rows: MonthRow[] = []
	for (const [month, bucket] of months) {
		rows.push({
			month,
			insertions: bucket.insertions,
			deletions: bucket.deletions,
			net: bucket.insertions - bucket.deletions,
		})
	}
	rows.sort((left, right) => left.month.localeCompare(right.month))
	return rows
}

function meModel(authorList: AuthorStats[], email: string): MeModel {
	const you = authorList.find((author) => author.email === email)
	if (you === undefined) return { email, found: false }

	const teamAll = sumSlice(authorList, 'all')
	const teamApp = sumSlice(authorList, 'app')
	const teamTests = sumSlice(authorList, 'tests')
	const yourChurn = absoluteChurn(you.all)
	const yourApp = absoluteChurn(you.app)
	const yourTests = absoluteChurn(you.tests)

	return {
		email,
		found: true,
		name: displayName(you),
		rankAll: rankLabel(authorList, 'all', email),
		rankApp: rankLabel(authorList, 'app', email),
		rankTests: rankLabel(authorList, 'tests', email),
		insertShare: percentNumber(you.all.insertions, teamAll.insertions),
		deletionShare: percentNumber(you.all.deletions, teamAll.deletions),
		churnShare: percentNumber(yourChurn, absoluteChurn(teamAll)),
		appChurnShare: percentNumber(yourApp, absoluteChurn(teamApp)),
		testChurnShare: percentNumber(yourTests, absoluteChurn(teamTests)),
		ownAppShare: percentNumber(yourApp, yourChurn),
		ownTestShare: percentNumber(yourTests, yourChurn),
		all: { insertions: you.all.insertions, deletions: you.all.deletions },
		app: { insertions: you.app.insertions, deletions: you.app.deletions },
		tests: { insertions: you.tests.insertions, deletions: you.tests.deletions },
	}
}

function topShare(authorList: AuthorStats[], count: number, totalChurn: number): number {
	let churn = 0
	const rows = ranked(authorList, 'all')
	for (const author of rows.slice(0, count)) churn += absoluteChurn(author.all)
	return percentNumber(churn, totalChurn)
}

function authorsToCover(authorList: AuthorStats[], fraction: number, totalChurn: number): number {
	if (totalChurn === 0) return 0
	let covered = 0
	let count = 0
	for (const author of ranked(authorList, 'all')) {
		covered += absoluteChurn(author.all)
		count += 1
		if (covered / totalChurn >= fraction) return count
	}
	return count
}

function renderReport(report: ReportModel, format: OutputFormat): string {
	if (format === 'json') return `${JSON.stringify(report, null, 2)}\n`
	if (format === 'md') return renderMd(report)
	if (format === 'html') return renderHtml(report)
	return renderTxt(report)
}

function renderTxt(report: ReportModel): string {
	reportLines = []
	captureReport = true
	try {
		writeLine('How to read this')
		writeLine(scopeParagraph(report))
		writeLine('')
		for (const entry of GLOSSARY) {
			writeLine(entry.term)
			writeLine(`  ${entry.meaning}`)
		}
		writeLine('')
		printReport(report)
	} finally {
		captureReport = false
	}
	return `${reportLines.join('\n')}\n`
}

function scopeParagraph(report: ReportModel): string {
	const sinceLabel = report.since ?? 'the first commit'
	return `Window: ${sinceLabel} through ${report.until} (author date). Files: ${fileModeLabel(report.fileMode)}. ${exclusionSummary(report)} Merges are excluded. Authors are grouped by email, and .mailmap is applied.`
}

function exclusionSummary(report: ReportModel): string {
	const parts: string[] = []
	if (report.exclusions.suffixes.length > 0) parts.push(`endings ${report.exclusions.suffixes.join(', ')}`)
	if (report.exclusions.excludeTests) parts.push('test files')
	if (report.exclusions.excludeLocales) parts.push('locale paths')
	if (parts.length === 0) return 'No extra endings were excluded.'
	return `Also excluded: ${parts.join('; ')}.`
}

function renderMd(report: ReportModel): string {
	const lines: string[] = []
	lines.push(`# Author churn — ${report.repo}`, '')
	lines.push('## How to read this', '', scopeParagraph(report), '')
	for (const entry of GLOSSARY) lines.push(`**${entry.term}.** ${entry.meaning}`, '')
	lines.push('## Summary', '')
	lines.push(`- Repo: ${report.repo}`)
	lines.push(`- Path: ${report.root}`)
	lines.push(`- Commits: ${formatCount(report.commits)}`)
	lines.push(`- Authors: ${formatCount(report.authorCount)}`)
	lines.push(
		`- Lines: +${formatCount(report.insertions)} / -${formatCount(report.deletions)} (net ${formatSigned(report.net)})`
	)
	lines.push(`- Tests are ${formatShare(report.testChurnShare)} of absolute churn.`)
	lines.push(`- ${concentrationSentence(report)}`, '')
	lines.push(...meLines(report).map((line) => (line.length === 0 ? '' : line)))
	if (report.me !== undefined) lines.push('')
	for (const slice of SLICE_KEYS) {
		lines.push(`## Top 5 ${SLICE_TITLES[slice].toLowerCase()}`, '')
		lines.push(markdownAuthorList(report.topAuthors[slice]), '')
	}
	lines.push('## Directories', '', markdownBuckets(report.directories, 'Directory'), '')
	lines.push('## Languages', '', markdownBuckets(report.languages, 'Extension'), '')
	lines.push('## Months', '', markdownMonths(report.months), '')
	for (const slice of SLICE_KEYS) {
		lines.push(`## ${SLICE_TITLES[slice]}`, '', markdownSlice(report.slices[slice]), '')
	}
	return `${lines.join('\n')}\n`
}

function renderHtml(report: ReportModel): string {
	const htmlStyle = `
:root { color-scheme: light; }
body { margin: 0; background: #f6f3ee; color: #1c1917; font: 16px/1.5 Georgia, "Iowan Old Style", Palatino, serif; }
.banner { background: #243028; color: #f6f3ee; padding: 2.4rem 1.5rem 3.2rem; }
.banner h1, h2, h3, h4, .stat span, th, .rank-badge { font-family: "Avenir Next", "Segoe UI", sans-serif; }
.eyebrow { margin: 0; letter-spacing: 0.14em; text-transform: uppercase; font-size: 0.75rem; color: #d6c4a3; }
.banner h1 { margin: 0.3rem 0 0.4rem; font-size: 2.1rem; line-height: 1.15; }
.banner p { margin: 0.15rem 0; }
.path, .window { color: #d9d3c7; }
.wrap { max-width: 980px; margin: -1.6rem auto 3rem; padding: 0 1.25rem; }
.card { background: #fffdfb; border: 1px solid #e6e0d6; border-radius: 14px; padding: 1.15rem 1.2rem 0.6rem; margin: 0 0 1rem; box-shadow: 0 8px 24px rgba(36, 48, 40, 0.05); }
h2 { margin: 0 0 0.8rem; font-size: 1.15rem; }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 0.75rem; }
.stat { background: #faf7f2; border-radius: 12px; padding: 0.8rem 0.9rem 0.7rem; }
.stat span { display: block; font-size: 0.72rem; letter-spacing: 0.06em; text-transform: uppercase; color: #57534e; }
.stat strong { display: block; margin-top: 0.2rem; font-size: 1.35rem; font-variant-numeric: tabular-nums; }
.plus strong, strong.plus, td.plus { color: #1f6b45; }
.minus strong, strong.minus, td.minus { color: #9a3412; }
.note { color: #3f3a34; }
table { width: 100%; border-collapse: collapse; margin: 0.4rem 0 0.8rem; }
th, td { padding: 0.45rem 0.55rem; border-bottom: 1px solid #efe8dc; text-align: right; font-variant-numeric: tabular-nums; }
th.name, td.name { text-align: left; }
th { background: #efe8dc; color: #3f3a34; font-size: 0.78rem; letter-spacing: 0.03em; }
tbody tr:hover { background: #faf6f0; }
tr.you { background: #f3ead6; }
tr.you:hover { background: #efe2c8; }
.glossary { display: grid; gap: 0.9rem; }
.glossary article { margin: 0; }
.glossary h3 { margin: 0; font-size: 0.95rem; color: #243028; }
.glossary p { margin: 0.2rem 0 0; color: #44403c; }
ol { margin: 0.2rem 0 0.8rem; padding-left: 1.2rem; }
.person { margin-top: 0.4rem; padding-top: 0.9rem; border-top: 1px solid #e6e0d6; }
.person-head { display: flex; justify-content: space-between; align-items: flex-end; gap: 1rem; }
.person-head h3 { margin: 0; font-size: 1.35rem; }
.person-head .email { margin: 0.15rem 0 0; color: #57534e; }
.rank-badge { margin: 0; background: #243028; color: #f6f3ee; border-radius: 999px; padding: 0.35rem 0.8rem; white-space: nowrap; }
.person-slices { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 0.75rem; margin-top: 0.85rem; }
.person-slices article { background: #faf7f2; border-radius: 12px; padding: 0.75rem 0.85rem; }
.person-slices h4 { margin: 0; font-size: 0.72rem; letter-spacing: 0.06em; text-transform: uppercase; color: #57534e; }
.person-slices .slice-rank { margin: 0.15rem 0 0.45rem; font-weight: 700; }
.metric { display: flex; justify-content: space-between; gap: 0.75rem; font-variant-numeric: tabular-nums; }
.metric span { color: #57534e; }
.split { margin: 0.9rem 0 0.4rem; }
.split-bar { display: flex; height: 10px; border-radius: 999px; overflow: hidden; background: #efe8dc; }
.split-bar .app { background: #243028; }
.split-bar .tests { background: #c4a574; }
.split p { margin: 0.35rem 0 0; color: #3f3a34; }
.table-tools { display: flex; flex-wrap: wrap; gap: 0.55rem; align-items: end; margin: 0 0 0.75rem; }
.table-tools label { display: grid; gap: 0.2rem; font-family: "Avenir Next", "Segoe UI", sans-serif; font-size: 0.72rem; letter-spacing: 0.05em; text-transform: uppercase; color: #57534e; }
.table-tools input[type="search"], .table-tools input[type="number"] { min-width: 10rem; padding: 0.4rem 0.55rem; border: 1px solid #d9d1c4; border-radius: 8px; background: #fff; color: #1c1917; font: 0.95rem/1.2 Georgia, "Iowan Old Style", Palatino, serif; }
.table-tools .check { display: flex; align-items: center; gap: 0.4rem; padding-bottom: 0.35rem; text-transform: none; letter-spacing: 0; font-size: 0.9rem; color: #3f3a34; }
.table-tools .status { margin-left: auto; padding-bottom: 0.4rem; color: #57534e; font-size: 0.85rem; }
th.sortable { cursor: pointer; user-select: none; }
th.sortable:hover { background: #e5d9c7; }
th.sortable .arrow { margin-left: 0.25rem; opacity: 0.35; }
th.sortable.asc .arrow, th.sortable.desc .arrow { opacity: 1; }
th.sortable.asc .arrow::after { content: " ▲"; }
th.sortable.desc .arrow::after { content: " ▼"; }
th.sortable .arrow::after { content: " ↕"; font-size: 0.75em; }
tr.hidden-row { display: none; }
@media (min-width: 800px) { .glossary { grid-template-columns: 1fr 1fr; } }
`
	const sinceLabel = report.since ?? 'the first commit'
	const stats = [
		statCard('Commits', formatCount(report.commits), ''),
		statCard('Authors', formatCount(report.authorCount), ''),
		statCard('Insertions', `+${formatCount(report.insertions)}`, 'plus'),
		statCard('Deletions', `-${formatCount(report.deletions)}`, 'minus'),
		statCard('Net', formatSigned(report.net), toneClass(report.net)),
		statCard('Tests', formatShare(report.testChurnShare), ''),
	].join('')
	const sections = [
		`<section class="card" id="summary"><h2>Summary</h2><div class="stats">${stats}</div><p class="note">${escapeHtml(concentrationSentence(report))}</p>${htmlMe(report)}</section>`,
		`<section class="card" id="how-to-read"><h2>How to read this</h2><p>${escapeHtml(scopeParagraph(report))}</p><div class="glossary">${GLOSSARY.map((entry) => `<article><h3>${escapeHtml(entry.term)}</h3><p>${escapeHtml(entry.meaning)}</p></article>`).join('')}</div></section>`,
		SLICE_KEYS.map(
			(slice) =>
				`<section class="card"><h2>Top 5 ${escapeHtml(SLICE_TITLES[slice].toLowerCase())}</h2>${htmlTop(report.topAuthors[slice])}</section>`
		).join(''),
		`<section class="card"><h2>Directories</h2>${htmlBuckets(report.directories, 'Directory')}</section>`,
		`<section class="card"><h2>Languages</h2>${htmlBuckets(report.languages, 'Extension')}</section>`,
		`<section class="card"><h2>Months</h2>${htmlMonths(report.months)}</section>`,
		SLICE_KEYS.map(
			(slice) =>
				`<section class="card"><h2>${escapeHtml(SLICE_TITLES[slice])}</h2>${htmlSlice(report.slices[slice])}</section>`
		).join(''),
	]
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Author churn — ${escapeHtml(report.repo)}</title>
<style>${htmlStyle}</style>
</head>
<body>
<header class="banner">
<p class="eyebrow">Author churn</p>
<h1>${escapeHtml(report.repo)}</h1>
<p class="path">${escapeHtml(report.root)}</p>
<p class="window">${escapeHtml(sinceLabel)} through ${escapeHtml(report.until)}</p>
</header>
<main class="wrap">
${sections.join('\n')}
</main>
<script>${htmlTableScript()}</script>
</body>
</html>
`
}

function htmlTableScript(): string {
	return `(() => {
  const parseSort = (value) => {
    if (value === undefined || value === null || value === '') return { kind: 'empty', value: 0 };
    const number = Number(value);
    if (!Number.isNaN(number)) return { kind: 'number', value: number };
    return { kind: 'text', value: String(value).toLowerCase() };
  };
  const compare = (left, right, direction) => {
    if (left.kind === 'empty' && right.kind !== 'empty') return 1;
    if (right.kind === 'empty' && left.kind !== 'empty') return -1;
    if (left.kind === 'number' && right.kind === 'number') {
      return direction === 'asc' ? left.value - right.value : right.value - left.value;
    }
    const delta = String(left.value).localeCompare(String(right.value));
    return direction === 'asc' ? delta : -delta;
  };
  const visibleBodyRows = (table) => [...table.tBodies[0].rows].filter((row) => !row.dataset.footer);
  const updateStatus = (table) => {
    const status = table.closest('.card')?.querySelector('[data-table-status]');
    if (!status) return;
    const rows = visibleBodyRows(table);
    const shown = rows.filter((row) => !row.classList.contains('hidden-row')).length;
    status.textContent = 'Showing ' + shown + ' of ' + rows.length;
  };
  const applyFilters = (table) => {
    const card = table.closest('.card');
    if (!card) return;
    const query = (card.querySelector('[data-filter-text]')?.value || '').trim().toLowerCase();
    const minShareRaw = card.querySelector('[data-filter-min-share]')?.value;
    const minShare = minShareRaw === undefined || minShareRaw === '' ? null : Number(minShareRaw);
    const highlightedOnly = card.querySelector('[data-filter-you]')?.checked === true;
    for (const row of visibleBodyRows(table)) {
      const haystack = (row.dataset.search || row.textContent || '').toLowerCase();
      const share = Number(row.dataset.churnShare || '0');
      const matchesText = query.length === 0 || haystack.includes(query);
      const matchesShare = minShare === null || Number.isNaN(minShare) || share >= minShare;
      const matchesYou = highlightedOnly === false || row.classList.contains('you');
      row.classList.toggle('hidden-row', !(matchesText && matchesShare && matchesYou));
    }
    const footer = table.tBodies[0].querySelector('tr[data-footer="1"]');
    if (footer) {
      const filtered = visibleBodyRows(table).some((row) => row.classList.contains('hidden-row'));
      footer.classList.toggle('hidden-row', filtered);
    }
    updateStatus(table);
  };
  const sortTable = (table, column, direction) => {
    const body = table.tBodies[0];
    const rows = visibleBodyRows(table);
    const footer = body.querySelector('tr[data-footer="1"]');
    rows.sort((left, right) => {
      const leftCell = left.cells[column];
      const rightCell = right.cells[column];
      return compare(
        parseSort(leftCell?.dataset.sort ?? leftCell?.textContent),
        parseSort(rightCell?.dataset.sort ?? rightCell?.textContent),
        direction
      );
    });
    for (const row of rows) body.appendChild(row);
    if (footer) body.appendChild(footer);
    for (const header of table.tHead.rows[0].cells) {
      header.classList.remove('asc', 'desc');
    }
    const active = table.tHead.rows[0].cells[column];
    if (active) active.classList.add(direction);
  };
  for (const table of document.querySelectorAll('table.interactive')) {
    updateStatus(table);
    for (const header of table.tHead.rows[0].cells) {
      if (!header.classList.contains('sortable')) continue;
      header.addEventListener('click', () => {
        const column = header.cellIndex;
        const next = header.classList.contains('asc') ? 'desc' : 'asc';
        sortTable(table, column, next);
      });
    }
    const card = table.closest('.card');
    if (!card) continue;
    for (const input of card.querySelectorAll('[data-filter-text], [data-filter-min-share], [data-filter-you]')) {
      const eventName = input.type === 'checkbox' ? 'change' : 'input';
      input.addEventListener(eventName, () => applyFilters(table));
    }
  }
})();`
}

function statCard(label: string, value: string, tone: string): string {
	const className = tone.length === 0 ? 'stat' : `stat ${tone}`
	return `<article class="${className}"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></article>`
}

function toneClass(value: number): string {
	if (value > 0) return 'plus'
	if (value < 0) return 'minus'
	return ''
}

function concentrationSentence(report: ReportModel): string {
	return `Concentration: top author ${formatShare(report.concentration.topAuthorShare)}, top 3 ${formatShare(report.concentration.top3Share)}. ${formatCount(report.concentration.authorsForHalf)} authors cover 50% of churn, ${formatCount(report.concentration.authorsForEighty)} cover 80%.`
}

function meLines(report: ReportModel): string[] {
	if (report.me === undefined) return []
	if (report.me.found === false) return [`No counted changes for ${report.me.email} in this window.`]
	const me = report.me
	return [
		`${me.name} is ${me.rankAll} by absolute churn (insertions + deletions).`,
		`All files: ${formatShare(me.insertShare)} of insertions, ${formatShare(me.deletionShare)} of deletions, ${formatShare(me.churnShare)} of absolute churn.`,
		`Without tests: ${me.rankApp} and ${formatShare(me.appChurnShare)} of that churn. Tests only: ${me.rankTests} and ${formatShare(me.testChurnShare)} of that churn.`,
		`Of their absolute churn, ${formatShare(me.ownAppShare)} is application code and ${formatShare(me.ownTestShare)} is tests.`,
		`Lines: +${formatCount(me.all.insertions)} / -${formatCount(me.all.deletions)} including tests, +${formatCount(me.app.insertions)} / -${formatCount(me.app.deletions)} without tests, +${formatCount(me.tests.insertions)} / -${formatCount(me.tests.deletions)} tests only.`,
	]
}

function markdownAuthorList(rows: AuthorRow[]): string {
	if (rows.length === 0) return '_None._'
	return rows
		.map((row) => {
			const mark = row.you ? ' *' : ''
			return `${row.rank}. ${escapeMd(row.name)}${mark} — ${formatShare(row.churnShare)} churn, +${formatCount(row.insertions)} / -${formatCount(row.deletions)}`
		})
		.join('\n')
}

function markdownBuckets(rows: BucketRow[], label: string): string {
	if (rows.length === 0) return '_None._'
	return markdownTable(
		[label, 'Insertions', 'Deletions', 'Net', 'Churn share'],
		rows.map((row) => [
			row.name,
			formatCount(row.insertions),
			formatCount(row.deletions),
			formatSigned(row.net),
			formatShare(row.churnShare),
		])
	)
}

function markdownMonths(months: MonthRow[]): string {
	const visible = visibleMonths(months)
	if (visible.rows.length === 0) return '_None._'
	const note =
		visible.earlier === undefined
			? ''
			: `Earlier (${formatCount(visible.earlier.count)} months): +${formatCount(visible.earlier.insertions)} / -${formatCount(visible.earlier.deletions)} (net ${formatSigned(visible.earlier.net)})\n\n`
	const table = markdownTable(
		['Month', 'Insertions', 'Deletions', 'Net'],
		visible.rows.map((row) => [
			row.month,
			formatCount(row.insertions),
			formatCount(row.deletions),
			formatSigned(row.net),
		])
	)
	return `${note}${table}`
}

function markdownSlice(model: SliceModel): string {
	const rows = model.authors.map((author) => [
		String(author.rank),
		author.you ? `${author.name} *` : author.name,
		author.email,
		formatCount(author.commits),
		formatCount(author.insertions),
		formatCount(author.deletions),
		formatSigned(author.net),
		formatShare(author.insertShare),
		formatShare(author.churnShare),
	])
	rows.push([
		'',
		'TOTAL',
		'',
		formatCount(model.commits),
		formatCount(model.insertions),
		formatCount(model.deletions),
		formatSigned(model.net),
		formatShare(model.insertions === 0 ? 0 : 100),
		formatShare(model.insertions + model.deletions === 0 ? 0 : 100),
	])
	return markdownTable(
		['#', 'Author', 'Email', 'Commits', 'Insertions', 'Deletions', 'Net', 'Insert share', 'Churn share'],
		rows
	)
}

function markdownTable(headers: string[], rows: string[][]): string {
	const head = `| ${headers.map((cell) => escapeMd(cell)).join(' | ')} |`
	const rule = `| ${headers.map(() => '---').join(' | ')} |`
	const body = rows.map((row) => `| ${row.map((cell) => escapeMd(cell)).join(' | ')} |`)
	return [head, rule, ...body].join('\n')
}

function htmlMe(report: ReportModel): string {
	const me = report.me
	if (me === undefined) return ''
	if (me.found === false) return `<p class="note">No counted changes for ${escapeHtml(me.email)} in this window.</p>`

	const allNet = me.all.insertions - me.all.deletions
	const appNet = me.app.insertions - me.app.deletions
	const testNet = me.tests.insertions - me.tests.deletions
	return `<aside class="person">
<header class="person-head"><div><h3>${escapeHtml(me.name)}</h3><p class="email">${escapeHtml(me.email)}</p></div><p class="rank-badge">${escapeHtml(me.rankAll)}</p></header>
<div class="person-slices">
${personSlice('All files', me.rankAll, me.all.insertions, me.all.deletions, allNet, me.churnShare)}
${personSlice('Without tests', me.rankApp, me.app.insertions, me.app.deletions, appNet, me.appChurnShare)}
${personSlice('Tests only', me.rankTests, me.tests.insertions, me.tests.deletions, testNet, me.testChurnShare)}
</div>
<div class="split"><div class="split-bar" role="img" aria-label="${formatShare(me.ownAppShare)} application code, ${formatShare(me.ownTestShare)} tests"><span class="app" style="width:${me.ownAppShare}%"></span><span class="tests" style="width:${me.ownTestShare}%"></span></div><p>${formatShare(me.ownAppShare)} of their churn is application code. ${formatShare(me.ownTestShare)} is tests. All files: ${formatShare(me.insertShare)} of insertions, ${formatShare(me.deletionShare)} of deletions.</p></div>
</aside>`
}

function personSlice(
	title: string,
	rank: string,
	insertions: number,
	deletions: number,
	net: number,
	churnShare: number
): string {
	return `<article><h4>${escapeHtml(title)}</h4><p class="slice-rank">${escapeHtml(rank)}</p><p class="metric"><span>Insertions</span><strong class="${toneClass(insertions)}">${escapeHtml(`+${formatCount(insertions)}`)}</strong></p><p class="metric"><span>Deletions</span><strong class="minus">${escapeHtml(`-${formatCount(deletions)}`)}</strong></p><p class="metric"><span>Net</span><strong class="${toneClass(net)}">${escapeHtml(formatSigned(net))}</strong></p><p class="metric"><span>Churn share</span><strong>${formatShare(churnShare)}</strong></p></article>`
}

function htmlTop(rows: AuthorRow[]): string {
	if (rows.length === 0) return '<p>None.</p>'
	return `<ol>${rows
		.map((row) => {
			const mark = row.you ? ' *' : ''
			return `<li>${escapeHtml(row.name)}${mark} — ${formatShare(row.churnShare)} churn, +${formatCount(row.insertions)} / -${formatCount(row.deletions)}</li>`
		})
		.join('')}</ol>`
}

type HtmlCell = {
	text: string
	sort?: string | number
}

type HtmlRow = {
	cells: HtmlCell[]
	you?: boolean
	footer?: boolean
	search?: string
	churnShare?: number
}

type HtmlTableOptions = {
	leftColumns: Set<number>
	filters?: 'authors' | 'search'
	searchLabel?: string
}

function htmlBuckets(rows: BucketRow[], label: string): string {
	if (rows.length === 0) return '<p>None.</p>'
	return htmlTable(
		[label, 'Insertions', 'Deletions', 'Net', 'Churn share'],
		rows.map((row) => ({
			cells: [
				{ text: row.name, sort: row.name },
				{ text: formatCount(row.insertions), sort: row.insertions },
				{ text: formatCount(row.deletions), sort: row.deletions },
				{ text: formatSigned(row.net), sort: row.net },
				{ text: formatShare(row.churnShare), sort: row.churnShare },
			],
			search: row.name,
			churnShare: row.churnShare,
		})),
		{ leftColumns: new Set([0]), filters: 'search', searchLabel: label }
	)
}

function htmlMonths(months: MonthRow[]): string {
	const visible = visibleMonths(months)
	if (visible.rows.length === 0) return '<p>None.</p>'
	const note =
		visible.earlier === undefined
			? ''
			: `<p>Earlier (${formatCount(visible.earlier.count)} months): +${formatCount(visible.earlier.insertions)} / -${formatCount(visible.earlier.deletions)} (net ${escapeHtml(formatSigned(visible.earlier.net))})</p>`
	return `${note}${htmlTable(
		['Month', 'Insertions', 'Deletions', 'Net'],
		visible.rows.map((row) => ({
			cells: [
				{ text: row.month, sort: row.month },
				{ text: formatCount(row.insertions), sort: row.insertions },
				{ text: formatCount(row.deletions), sort: row.deletions },
				{ text: formatSigned(row.net), sort: row.net },
			],
			search: row.month,
		})),
		{ leftColumns: new Set([0]), filters: 'search', searchLabel: 'Month' }
	)}`
}

function htmlSlice(model: SliceModel): string {
	const rows: HtmlRow[] = model.authors.map((author) => ({
		cells: [
			{ text: String(author.rank), sort: author.rank },
			{ text: author.you ? `${author.name} *` : author.name, sort: author.name },
			{ text: author.email, sort: author.email },
			{ text: formatCount(author.commits), sort: author.commits },
			{ text: formatCount(author.insertions), sort: author.insertions },
			{ text: formatCount(author.deletions), sort: author.deletions },
			{ text: formatSigned(author.net), sort: author.net },
			{ text: formatShare(author.insertShare), sort: author.insertShare },
			{ text: formatShare(author.churnShare), sort: author.churnShare },
		],
		you: author.you === true,
		search: `${author.name} ${author.email}`,
		churnShare: author.churnShare,
	}))
	rows.push({
		cells: [
			{ text: '', sort: '' },
			{ text: 'TOTAL', sort: 'TOTAL' },
			{ text: '', sort: '' },
			{ text: formatCount(model.commits), sort: model.commits },
			{ text: formatCount(model.insertions), sort: model.insertions },
			{ text: formatCount(model.deletions), sort: model.deletions },
			{ text: formatSigned(model.net), sort: model.net },
			{ text: formatShare(model.insertions === 0 ? 0 : 100), sort: model.insertions === 0 ? 0 : 100 },
			{
				text: formatShare(model.insertions + model.deletions === 0 ? 0 : 100),
				sort: model.insertions + model.deletions === 0 ? 0 : 100,
			},
		],
		footer: true,
	})
	return htmlTable(
		['#', 'Author', 'Email', 'Commits', 'Insertions', 'Deletions', 'Net', 'Insert share', 'Churn share'],
		rows,
		{ leftColumns: new Set([1, 2]), filters: 'authors' }
	)
}

function htmlTable(headers: string[], rows: HtmlRow[], options: HtmlTableOptions): string {
	const head = headers
		.map((cell, index) => {
			const className = htmlHeaderClass(index, options.leftColumns)
			return `<th${className} data-column="${index}">${escapeHtml(cell)}<span class="arrow" aria-hidden="true"></span></th>`
		})
		.join('')
	const body = rows
		.map((row) => {
			const classes: string[] = []
			if (row.you === true) classes.push('you')
			const attrs: string[] = []
			if (classes.length > 0) attrs.push(`class="${classes.join(' ')}"`)
			if (row.footer === true) attrs.push('data-footer="1"')
			if (row.search !== undefined) attrs.push(`data-search="${escapeHtml(row.search)}"`)
			if (row.churnShare !== undefined) attrs.push(`data-churn-share="${row.churnShare}"`)
			const cells = row.cells
				.map((cell, index) => {
					const sort = cell.sort === undefined ? '' : ` data-sort="${escapeHtml(String(cell.sort))}"`
					return `<td${htmlCellClass(cell.text, index, options.leftColumns)}${sort}>${escapeHtml(cell.text)}</td>`
				})
				.join('')
			return `<tr${attrs.length === 0 ? '' : ` ${attrs.join(' ')}`}>${cells}</tr>`
		})
		.join('')
	const tools = htmlTableTools(options, rows)
	return `${tools}<table class="interactive"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`
}

function htmlTableTools(options: HtmlTableOptions, rows: HtmlRow[]): string {
	if (options.filters === undefined) return ''
	const count = rows.filter((row) => row.footer !== true).length
	const hasYou = rows.some((row) => row.you === true)
	const searchLabel = options.searchLabel ?? 'Search'
	const authorFilters =
		options.filters === 'authors'
			? `<label>Min churn %<input type="number" min="0" max="100" step="0.1" data-filter-min-share placeholder="0"></label>${hasYou ? '<label class="check"><input type="checkbox" data-filter-you> Highlighted only</label>' : ''}`
			: ''
	return `<div class="table-tools"><label>${escapeHtml(searchLabel)}<input type="search" data-filter-text placeholder="Type to filter"></label>${authorFilters}<p class="status" data-table-status>Showing ${formatCount(count)} of ${formatCount(count)}</p></div>`
}

function htmlHeaderClass(index: number, leftColumns: Set<number>): string {
	const classes = ['sortable']
	if (leftColumns.has(index)) classes.push('name')
	return ` class="${classes.join(' ')}"`
}

function htmlCellClass(cell: string, index: number, leftColumns: Set<number>): string {
	const classes: string[] = []
	if (leftColumns.has(index)) classes.push('name')
	if (cell.startsWith('+')) classes.push('plus')
	else if (cell.startsWith('-')) classes.push('minus')
	if (classes.length === 0) return ''
	return ` class="${classes.join(' ')}"`
}

function visibleMonths(months: MonthRow[]): {
	earlier: { count: number; insertions: number; deletions: number; net: number } | undefined
	rows: MonthRow[]
} {
	if (months.length <= 18) return { earlier: undefined, rows: months }
	const older = months.slice(0, -12)
	let insertions = 0
	let deletions = 0
	for (const row of older) {
		insertions += row.insertions
		deletions += row.deletions
	}
	return {
		earlier: { count: older.length, insertions, deletions, net: insertions - deletions },
		rows: months.slice(-12),
	}
}

function escapeMd(value: string): string {
	return value.replaceAll('|', '\\|').replaceAll('\n', ' ')
}

function escapeHtml(value: string): string {
	return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function formatCount(value: number): string {
	return value.toLocaleString('en-US')
}

function printReport(report: ReportModel): void {
	const sinceLabel = report.since ?? 'first commit'
	writeLine(`Repo: ${report.repo}`)
	writeLine(`Path: ${report.root}`)
	writeLine(`Window: ${sinceLabel} through ${report.until} (author date)`)
	writeLine(`Files: ${fileModeLabel(report.fileMode)}`)
	writeLine('Merges excluded. Binary paths skipped. Grouped by email. .mailmap applied.')
	writeLine('')
	writeLine(
		`Commits: ${report.commits.toLocaleString('en-US')}. Authors: ${report.authorCount.toLocaleString('en-US')}.`
	)
	writeLine(
		`Lines: +${report.insertions.toLocaleString('en-US')} / -${report.deletions.toLocaleString('en-US')} (net ${formatSigned(report.net)}).`
	)
	writeLine(`Tests are ${formatShare(report.testChurnShare)} of absolute churn.`)
	writeLine(
		`Concentration: top author ${formatShare(report.concentration.topAuthorShare)}, top 3 ${formatShare(report.concentration.top3Share)}. ${report.concentration.authorsForHalf.toLocaleString('en-US')} authors cover 50% of churn, ${report.concentration.authorsForEighty.toLocaleString('en-US')} cover 80%.`
	)

	if (report.me !== undefined) {
		writeLine('')
		printMe(report.me)
	}

	for (const slice of SLICE_KEYS) {
		writeLine('')
		writeLine(`Top 5 ${SLICE_TITLES[slice].toLowerCase()}`)
		printTop(report.topAuthors[slice])
	}

	writeLine('')
	writeLine('Directories')
	printBuckets(report.directories, 'Directory')
	writeLine('')
	writeLine('Languages')
	printBuckets(report.languages, 'Extension')
	writeLine('')
	writeLine('Months')
	printMonths(report.months)
	writeLine('')

	for (const slice of SLICE_KEYS) {
		printSliceTable(slice, report.slices[slice])
		writeLine('')
	}
}

function printMe(me: MeModel): void {
	if (me.found === false) {
		writeLine(`No counted changes for ${me.email} in this window.`)
		return
	}
	writeLine(`${me.name} is ${me.rankAll} by absolute churn (insertions + deletions).`)
	writeLine(
		`All files: ${formatShare(me.insertShare)} of insertions, ${formatShare(me.deletionShare)} of deletions, ${formatShare(me.churnShare)} of absolute churn.`
	)
	writeLine(
		`Without tests: ${me.rankApp} and ${formatShare(me.appChurnShare)} of that churn. Tests only: ${me.rankTests} and ${formatShare(me.testChurnShare)} of that churn.`
	)
	writeLine(
		`Of their absolute churn, ${formatShare(me.ownAppShare)} is application code and ${formatShare(me.ownTestShare)} is tests.`
	)
	writeLine(
		`Lines: +${me.all.insertions.toLocaleString('en-US')} / -${me.all.deletions.toLocaleString('en-US')} including tests, +${me.app.insertions.toLocaleString('en-US')} / -${me.app.deletions.toLocaleString('en-US')} without tests, +${me.tests.insertions.toLocaleString('en-US')} / -${me.tests.deletions.toLocaleString('en-US')} tests only.`
	)
}

function printTop(rows: AuthorRow[]): void {
	if (rows.length === 0) {
		writeLine('  (none)')
		return
	}
	for (const row of rows) {
		const mark = row.you ? ' *' : ''
		writeLine(
			`  ${row.rank}. ${row.name}${mark} — ${formatShare(row.churnShare)} churn, +${row.insertions.toLocaleString('en-US')} / -${row.deletions.toLocaleString('en-US')}`
		)
	}
}

function printBuckets(rows: BucketRow[], label: string): void {
	if (rows.length === 0) {
		writeLine('  (none)')
		return
	}
	const table = [
		[label, 'Insertions', 'Deletions', 'Net', 'Churn share'],
		...rows.map((row) => [
			row.name,
			row.insertions.toLocaleString('en-US'),
			row.deletions.toLocaleString('en-US'),
			formatSigned(row.net),
			formatShare(row.churnShare),
		]),
	]
	writeTable(table, new Set([0]))
}

function printMonths(months: MonthRow[]): void {
	const visible = visibleMonths(months)
	if (visible.rows.length === 0) {
		writeLine('  (none)')
		return
	}
	if (visible.earlier !== undefined) {
		writeLine(
			`Earlier (${formatCount(visible.earlier.count)} months): +${formatCount(visible.earlier.insertions)} / -${formatCount(visible.earlier.deletions)} (net ${formatSigned(visible.earlier.net)})`
		)
	}
	const table = [
		['Month', 'Insertions', 'Deletions', 'Net'],
		...visible.rows.map((row) => [
			row.month,
			formatCount(row.insertions),
			formatCount(row.deletions),
			formatSigned(row.net),
		]),
	]
	writeTable(table, new Set([0]))
}

function printSliceTable(slice: SliceKey, model: SliceModel): void {
	writeLine(SLICE_TITLES[slice])
	const table = [
		['#', 'Author', 'Email', 'Commits', 'Insertions', 'Deletions', 'Net', 'Insert share', 'Churn share'],
		...model.authors.map((author) => [
			String(author.rank),
			author.you ? `${author.name} *` : author.name,
			author.email,
			author.commits.toLocaleString('en-US'),
			author.insertions.toLocaleString('en-US'),
			author.deletions.toLocaleString('en-US'),
			formatSigned(author.net),
			formatShare(author.insertShare),
			formatShare(author.churnShare),
		]),
		[
			'',
			'TOTAL',
			'',
			model.commits.toLocaleString('en-US'),
			model.insertions.toLocaleString('en-US'),
			model.deletions.toLocaleString('en-US'),
			formatSigned(model.net),
			formatShare(model.insertions === 0 ? 0 : 100),
			formatShare(model.insertions + model.deletions === 0 ? 0 : 100),
		],
	]
	writeTable(table, new Set([1, 2]))
}

function fileModeLabel(fileMode: FileMode): string {
	if (fileMode === 'all') return 'all text files, including lockfiles and build output'
	if (fileMode === 'code') return 'common source extensions, excluding lockfiles and build output'
	return 'text files, excluding lockfiles and build output'
}

function ranked(authorList: AuthorStats[], slice: SliceKey): AuthorStats[] {
	return authorList
		.filter((author) => absoluteChurn(author[slice]) > 0)
		.sort((left, right) => {
			const delta = absoluteChurn(right[slice]) - absoluteChurn(left[slice])
			if (delta !== 0) return delta
			return left.email.localeCompare(right.email)
		})
}

function rankOf(authorList: AuthorStats[], slice: SliceKey, email: string): number {
	const index = ranked(authorList, slice).findIndex((author) => author.email === email)
	return index === -1 ? 0 : index + 1
}

function rankLabel(authorList: AuthorStats[], slice: SliceKey, email: string): string {
	const rank = rankOf(authorList, slice, email)
	const total = ranked(authorList, slice).length
	if (rank === 0) return 'unranked'
	return `#${rank} of ${total}`
}

function sumSlice(authorList: AuthorStats[], slice: SliceKey): LineStats {
	const total = emptyStats()
	for (const author of authorList) {
		const stats = author[slice]
		total.insertions += stats.insertions
		total.deletions += stats.deletions
		for (const hash of stats.commits) total.commits.add(hash)
	}
	return total
}

function absoluteChurn(stats: LineStats): number {
	return stats.insertions + stats.deletions
}

function displayName(author: AuthorStats): string {
	let best = author.email
	let bestCount = -1
	for (const [name, count] of author.nameCounts) {
		if (count > bestCount || (count === bestCount && name.localeCompare(best) < 0)) {
			best = name
			bestCount = count
		}
	}
	return best
}

function percentNumber(part: number, whole: number): number {
	if (whole === 0) return 0
	return Math.round((part / whole) * 1000) / 10
}

function formatShare(value: number): string {
	return `${value.toFixed(1)}%`
}

function formatSigned(value: number): string {
	const formatted = Math.abs(value).toLocaleString('en-US')
	if (value > 0) return `+${formatted}`
	if (value < 0) return `-${formatted}`
	return '0'
}

function monthKey(time: number): string {
	const date = new Date(time)
	const year = date.getFullYear()
	const month = String(date.getMonth() + 1).padStart(2, '0')
	return `${year}-${month}`
}

function formatYmd(date: Date): string {
	const year = date.getFullYear()
	const month = String(date.getMonth() + 1).padStart(2, '0')
	const day = String(date.getDate()).padStart(2, '0')
	return `${year}-${month}-${day}`
}

function formatUtcYmd(date: Date): string {
	const year = date.getUTCFullYear()
	const month = String(date.getUTCMonth() + 1).padStart(2, '0')
	const day = String(date.getUTCDate()).padStart(2, '0')
	return `${year}-${month}-${day}`
}

function formatInstant(time: number): string {
	const date = new Date(time)
	const hours = String(date.getHours()).padStart(2, '0')
	const minutes = String(date.getMinutes()).padStart(2, '0')
	return `${formatYmd(date)} ${hours}:${minutes}`
}

function baseName(filePath: string): string {
	const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
	if (slash === -1) return filePath
	return filePath.slice(slash + 1)
}

function writeTable(rows: string[][], leftColumns: Set<number>): void {
	const widths =
		rows[0]?.map((_cell, column) => {
			let width = 0
			for (const row of rows) width = Math.max(width, row[column]?.length ?? 0)
			return width
		}) ?? []

	for (const row of rows) {
		const line = row
			.map((cell, column) => pad(cell, widths[column] ?? 0, leftColumns.has(column) ? 'left' : 'right'))
			.join('  ')
		writeLine(line)
	}
}

function pad(value: string, width: number, align: 'left' | 'right'): string {
	if (value.length >= width) return value
	const gap = ' '.repeat(width - value.length)
	return align === 'left' ? `${value}${gap}` : `${gap}${value}`
}

function writeLine(text = ''): void {
	if (captureReport) {
		reportLines.push(text)
		return
	}
	process.stdout.write(`${text}\n`)
}
