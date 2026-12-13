// A small shell reader for the `PreToolUse` hook: splits a command line into simple commands (on `;`, `&&`, `||`, `|`,
// `&`, newlines and subshells), respecting quotes, and keeps each command's words, redirection targets and heredoc
// bodies apart. Command substitutions (`$(...)`, backticks) are read as commands of their own. It is not a full shell
// parser: it reads text, so a script file, a variable or an encoded command stays invisible to it (ADR 0038).

export interface ShellCommand {
  /** Words after quote removal, wrappers included (`sudo`, `env`, `X=1`, ...). */
  words: string[]
  /** Targets of output redirections (`>`, `>>`, `>|`, `&>`, `N>`). */
  writes: string[]
  /** Heredoc bodies and here-strings: text fed to the command, not run by the shell. */
  input: string[]
  /** Commands joined by `|` share a pipeline number. */
  pipeline: number
}

export function parseShell(source: string): ShellCommand[] {
  const out: ShellCommand[] = []
  let pipeline = 0
  let current: ShellCommand = { words: [], writes: [], input: [], pipeline }
  let word = ''
  let inWord = false
  let pendingTarget: 'write' | 'read' | 'heredoc' | 'herestring' | null = null
  const heredocs: { delimiter: string; command: ShellCommand }[] = []
  let i = 0

  const endWord = () => {
    if (!inWord) return
    if (pendingTarget === 'write') current.writes.push(word)
    else if (pendingTarget === 'heredoc') heredocs.push({ delimiter: word, command: current })
    else if (pendingTarget === 'herestring') current.input.push(word)
    else if (pendingTarget !== 'read') current.words.push(word)
    pendingTarget = null
    word = ''
    inWord = false
  }
  const endCommand = (nextPipeline: boolean) => {
    endWord()
    if (current.words.length || current.writes.length || current.input.length) out.push(current)
    if (!nextPipeline) pipeline++
    current = { words: [], writes: [], input: [], pipeline }
  }
  const readHeredocBodies = () => {
    while (heredocs.length) {
      const { delimiter, command } = heredocs.shift()!
      const lines: string[] = []
      while (i < source.length) {
        const end = source.indexOf('\n', i)
        const line = source.slice(i, end === -1 ? source.length : end)
        i = end === -1 ? source.length : end + 1
        if (line.replace(/^\t+/, '') === delimiter) break
        lines.push(line)
      }
      command.input.push(lines.join('\n'))
    }
  }
  /** Reads a balanced `$( ... )` starting after `$(`; returns the inner text and moves `i` past `)`. */
  const readSubstitution = (): string => {
    let depth = 1
    const start = i
    let quote: string | null = null
    while (i < source.length) {
      const ch = source[i]!
      if (quote) {
        if (ch === quote) quote = null
        else if (ch === '\\' && quote === '"') i++
      } else if (ch === "'" || ch === '"') quote = ch
      else if (ch === '(') depth++
      else if (ch === ')' && --depth === 0) break
      i++
    }
    const inner = source.slice(start, i)
    i++
    return inner
  }

  while (i < source.length) {
    const ch = source[i]!
    if (ch === '\\' && i + 1 < source.length) {
      if (source[i + 1] !== '\n') word += source[i + 1]
      inWord = inWord || source[i + 1] !== '\n'
      i += 2
      continue
    }
    if (ch === "'") {
      const end = source.indexOf("'", i + 1)
      word += source.slice(i + 1, end === -1 ? source.length : end)
      inWord = true
      i = end === -1 ? source.length : end + 1
      continue
    }
    if (ch === '"') {
      inWord = true
      i++
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '\\' && i + 1 < source.length) {
          word += source[i + 1]
          i += 2
        } else if (source[i] === '$' && source[i + 1] === '(') {
          i += 2
          const inner = readSubstitution()
          out.push(...parseShell(inner).map((command) => ({ ...command, pipeline: command.pipeline + 10_000 * (out.length + 1) })))
          word += `$(${inner})`
        } else word += source[i++]
      }
      i++
      continue
    }
    if (ch === '$' && source[i + 1] === '(') {
      i += 2
      const inner = readSubstitution()
      out.push(...parseShell(inner).map((command) => ({ ...command, pipeline: command.pipeline + 10_000 * (out.length + 1) })))
      word += `$(${inner})`
      inWord = true
      continue
    }
    if (ch === '`') {
      const end = source.indexOf('`', i + 1)
      const inner = source.slice(i + 1, end === -1 ? source.length : end)
      out.push(...parseShell(inner).map((command) => ({ ...command, pipeline: command.pipeline + 10_000 * (out.length + 1) })))
      word += `\`${inner}\``
      inWord = true
      i = end === -1 ? source.length : end + 1
      continue
    }
    if (ch === '#' && !inWord) {
      while (i < source.length && source[i] !== '\n') i++
      continue
    }
    if (ch === '\n') {
      endCommand(false)
      i++
      readHeredocBodies()
      continue
    }
    if (ch === ';' || ch === '(' || ch === ')') {
      endCommand(false)
      i++
      continue
    }
    if (ch === '|') {
      const or = source[i + 1] === '|'
      endCommand(!or)
      i += or ? 2 : source[i + 1] === '&' ? 2 : 1
      continue
    }
    if (ch === '&') {
      if (source[i + 1] === '>') {
        endWord()
        i += source[i + 2] === '>' ? 3 : 2
        pendingTarget = 'write'
        continue
      }
      endCommand(false)
      i += source[i + 1] === '&' ? 2 : 1
      continue
    }
    if (ch === '>' || ch === '<') {
      // A word made only of digits right before the operator is a file descriptor (`2>`), not an argument.
      if (inWord && /^\d+$/.test(word)) {
        word = ''
        inWord = false
      } else endWord()
      if (ch === '<') {
        if (source.startsWith('<<<', i)) {
          i += 3
          pendingTarget = 'herestring'
        } else if (source.startsWith('<<', i)) {
          i += source[i + 2] === '-' ? 3 : 2
          pendingTarget = 'heredoc'
        } else {
          i++
          pendingTarget = 'read'
        }
      } else {
        i += source[i + 1] === '>' || source[i + 1] === '|' ? 2 : 1
        // `>&2` and `2>&1` duplicate a descriptor: nothing is written to a file.
        if (source[i] === '&') {
          i++
          while (i < source.length && /[\d-]/.test(source[i]!)) i++
          continue
        }
        pendingTarget = 'write'
      }
      while (source[i] === ' ' || source[i] === '\t') i++
      continue
    }
    if (ch === ' ' || ch === '\t') {
      endWord()
      i++
      continue
    }
    word += ch
    inWord = true
    i++
  }
  endCommand(false)
  return out
}

const PREFIX_WORDS = new Set(['sudo', 'doas', 'env', 'exec', 'command', 'builtin', 'nohup', 'time', 'nice', 'ionice', 'xargs', 'stdbuf', 'timeout', 'chronic', '{', '}', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until'])

/** The command a simple command runs, past environment assignments and wrappers (`sudo`, `env`, `timeout 60`, ...). */
export function commandOf(words: string[]): { name: string; args: string[] } {
  let j = 0
  for (;;) {
    while (j < words.length && /^[A-Za-z_]\w*=/.test(words[j]!)) j++
    if (j < words.length && PREFIX_WORDS.has(words[j]!)) {
      j++
      // A wrapper's own options and values: flags, numbers or durations (`nice -n 10`, `timeout 60s`), assignments.
      while (j < words.length && (/^-/.test(words[j]!) || /^\d+(?:\.\d+)?[smhd]?$/.test(words[j]!) || /^[A-Za-z_]\w*=/.test(words[j]!))) j++
      continue
    }
    break
  }
  const name = (words[j] ?? '').split('/').pop() ?? ''
  return { name, args: words.slice(j + 1) }
}
