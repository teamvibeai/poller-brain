// Lexing shared by two readers of shell input; neither executes anything.
// simpleCommands splits literal words for the deny-list and telemetry redaction.
// scanCommandList reads compound syntax for the backgrounding hook.

// Inside double quotes (and double-quoted heredoc delimiters) a backslash only
// escapes these characters; before any other it stays literal.
const DOUBLE_QUOTE_ESCAPES = '\\"$`';

function skipContinuations(source, i) {
  while (source[i] === "\\" && source[i + 1] === "\n") i += 2;
  return i;
}

// Decode the backslash escape at source[i]. With escapable, other characters
// keep their backslash. Backslash-newline decodes to nothing; null means the
// input ends at the backslash.
function readEscape(source, i, escapable) {
  const next = source[i + 1];
  if (next === undefined) return null;
  const end = i + 2;
  if (next === "\n") return { value: "", end };
  return { value: escapable && !escapable.includes(next) ? "\\" + next : next, end };
}

// Read a quoted span from just after its opener. Kinds: "'" is literal, '"'
// decodes escapes, "ansi" only keeps an escaped closer from ending the span.
// Returns the index after the closer; ~index (negative) at a $ or backtick
// inside double quotes when pause is set, for the caller to handle and resume;
// or null when unterminated. text(i) returns the current source, which a caller
// may rewrite while reading. Pausing, rather than calling back, keeps this
// reader off the stack while a caller recurses into a substitution.
function readQuoted(text, i, kind, pause, emit) {
  const close = kind === '"' ? '"' : "'";
  for (;;) {
    const source = text(i);
    if (i >= source.length) return null;
    const ch = source[i];
    if (ch === close) return i + 1;
    if (ch === "\\" && kind !== "'") {
      if (kind === "ansi") {
        if (i + 1 >= source.length) return null;
        i += 2;
        continue;
      }
      const escape = readEscape(source, i, DOUBLE_QUOTE_ESCAPES);
      if (!escape) return null;
      emit?.(escape.value);
      i = escape.end;
      continue;
    }
    if (pause && kind === '"' && (ch === "$" || ch === "`")) return ~i;
    emit?.(ch);
    i++;
  }
}

// Split literal words and command boundaries without executing shell input.
// Unsupported syntax (expansions, redirects, compound commands) fails open.
export function simpleCommands(input, { allowEnvReferences = false, stripSudo = true } = {}) {
  const commands = [];
  let words = [], word = "", started = false;
  const finishWord = () => {
    if (started) words.push(word);
    word = "";
    started = false;
  };
  const emit = (value) => { word += value; };
  // Telemetry may retain literal variable names, never evaluate them. Other
  // expansions stay unsupported; the deny-list keeps its original defaults.
  const expand = (source, i) => {
    if (allowEnvReferences && source[i] === "$") {
      const ref = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})/.exec(source.slice(i));
      if (ref) {
        emit(ref[0]);
        started = true;
        return i + ref[0].length;
      }
    }
    if (source[i] !== "$" || source[i + 1] !== "$") return -1;
    emit("$$"); // Known PID expansion, used in /proc/$$/mem.
    started = true;
    return i + 2;
  };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "\\") {
      const escape = readEscape(input, i);
      if (!escape) return [];
      if (escape.value) {
        emit(escape.value);
        started = true;
      }
      i = escape.end - 1;
    } else if (ch === "'" || ch === '"') {
      started = true;
      let end = readQuoted(() => input, i + 1, ch, true, emit);
      while (end !== null && end < 0) {
        const after = expand(input, ~end);
        if (after < 0) return [];
        end = readQuoted(() => input, after, ch, true, emit);
      }
      if (end === null) return [];
      i = end - 1;
    } else if (ch === "`" || ch === "$") {
      const end = expand(input, i);
      if (end < 0) return [];
      i = end - 1;
    } else if ("<>(){}".includes(ch)) {
      return [];
    } else if (ch === "#" && !started) {
      while (i < input.length && input[i] !== "\n") i++;
      i--; // Let the newline finish this simple command.
    } else if ("&;|\n".includes(ch)) {
      finishWord();
      let separator = ch;
      // Every operator needs a command on its left; only a newline may be blank.
      if (!words.length && ch !== "\n") return [];
      if ("&|".includes(ch)) {
        // Join logical continuations before recognizing a paired operator.
        // Look ahead only here: quotes and physical comment endings retain
        // their existing handling, and heredocs still fail open at '<'.
        let next = skipContinuations(input, i + 1);
        if (input[next] === ch) {
          separator += ch;
          i = next;
        } else if (ch === "|" && input[next] === "&") {
          i = next; // |& is one pipe operator; report it as "|".
        }
      }
      // Empty boundaries (including continuation newlines/comments) keep adjacency.
      if (words.length) commands.push({ words, separator });
      words = [];
    } else if (ch === " " || ch === "\t") {
      finishWord();
    } else {
      word += ch;
      started = true;
    }
  }
  finishWord();
  if (words.length) commands.push({ words, separator: "" });
  // A trailing pipe or logical operator still needs a command on its right.
  else if (["|", "||", "&&"].includes(commands.at(-1)?.separator)) return [];
  // Support the existing literal `sudo command ...` forms, without guessing options.
  return commands.map(({ words, separator }) => ({
    words: stripSudo && words[0] === "sudo" ? words.slice(1) : words,
    separator,
  }));
}

// Report, in reading order, each control operator "&" and each command-position
// "coproc" that Bash would act on, including inside executable substitutions.
// What to do about them is the caller's policy.
// Quotes (including $'...'), ${...}, arithmetic, [[ ]], case patterns and heredoc
// bodies are opaque to "&". $(...), backticks and process substitutions recurse,
// including inside expandable words and terminated heredocs. Logical tokens join
// backslash-newline except in literal quotes/comments and quoted heredoc bodies.
// Readers commit only balanced, understood constructs; uncertainty rolls back
// their candidates and keeps independent segments. This is a lexer, not a Bash
// parser. Known limits: EOF-terminated expandable heredoc substitutions; exotic
// ANSI-C / Unicode heredoc delimiters needing byte/locale semantics; unclassified
// array words containing bare brackets (their siblings may be missed); unmodeled
// function compound bodies; unparseable or excessively nested syntax.
// dataOnly reads heredoc body text, where only expansions are executable.
export function scanCommandList(source, { dataOnly = false } = {}) {
  const found = [];
  // Substitution bodies are parsed on their own and report into the same list.
  const nested = (body, options) => {
    for (const token of scanCommandList(body, options)) found.push(token);
  };
  let i = 0;
  let functionDepth = 0;
  const uncertain = () => { throw new Error("Unclassified shell syntax"); };
  const starts = (text) => source.startsWith(text, i);
  const boundary = (c) => c === undefined || /[\s;&|<>()]/.test(c);
  const keyword = (text) => starts(text) && boundary(source[i + text.length]);

  // Form logical tokens before recognizing operators/openers. Stop before
  // quotes and physical newlines: their readers own continuation handling,
  // especially literal single quotes and quoted-delimiter heredoc bodies.
  // Stop at # too: shell comments end at the physical newline.
  let logicalEnd = 0;
  function logical() {
    if (i < logicalEnd) return;
    let p = i;
    while (p < source.length && !["'", "\"", "`", "#", "\n"].includes(source[p])) {
      if (source[p] === "\\") {
        const joined = skipContinuations(source, p);
        if (joined > p) {
          source = source.slice(0, p) + source.slice(joined);
          continue;
        }
        p += 2;
      } else p++;
    }
    logicalEnd = p;
  }
  function escape() {
    if (i + 1 >= source.length) uncertain();
    i += 2;
  }

  // Recover only the unresolved word/construct up to the next list segment.
  // Quotes still protect separators. In particular an unfinished quote cannot
  // turn its literal text into an executable command on recovery.
  function recover(start) {
    i = start;
    while (i < source.length) {
      const c = source[i];
      if (c === "\\") { i = Math.min(i + 2, source.length); continue; }
      if (c === "'" || c === "\"" || c === "`") {
        const q = source[i++];
        while (i < source.length && source[i] !== q) {
          if (q !== "'" && source[i] === "\\") i++;
          i++;
        }
        if (i < source.length) i++;
        continue;
      }
      if (/[\n;|]/.test(c) || starts("&&")) return;
      i++;
    }
  }
  function guarded(read) {
    const start = i;
    const saved = found.length;
    try { read(); }
    catch (error) {
      found.length = saved;
      // A function body must be understood as a whole compound command.
      // Its recovery text cannot supply command-position evidence.
      if (functionDepth) throw error;
      recover(start);
    }
  }

  // Sources for readQuoted: only double quotes join continuations as they go.
  const literalText = () => source;
  const joinedText = (at) => { i = at; logical(); return source; };
  function quote(mark) {
    const text = mark === '"' ? joinedText : literalText;
    let end = readQuoted(text, i + 1, mark, true);
    while (end !== null && end < 0) {
      i = ~end;
      if (!expansion(true)) {
        if (source[i] === "`") backtick();
        else i++; // A $ with no expansion is literal.
      }
      end = readQuoted(text, i, mark, true);
    }
    if (end === null) uncertain();
    i = end;
  }
  function backtick() {
    i++;
    let body = "";
    // Backtick substitution removes these escapes before parsing its body.
    while (i < source.length) {
      if (source[i] === "`") {
        i++;
        nested(body);
        return;
      }
      if (source[i] === "\\") {
        const escape = readEscape(source, i, "$`\\");
        if (!escape) uncertain();
        // Other pairs are copied one character at a time, backslash first.
        if (escape.value.length < 2) {
          body += escape.value;
          i = escape.end;
          continue;
        }
      }
      body += source[i++];
    }
    uncertain();
  }
  function parameter(quoted) {
    i += 2;
    while (i < source.length) {
      logical();
      if (source[i] === "}") { i++; return; }
      if (wordPart(quoted)) continue;
      // A bare { in a default value does not nest parameter expansions.
      i++;
    }
    uncertain();
  }
  function arithmetic(prefix, legacy = false) {
    i += prefix;
    let depth = 0;
    while (i < source.length) {
      logical();
      if (!depth && starts(legacy ? "]" : "))")) { i += legacy ? 1 : 2; return; }
      if (wordPart()) continue;
      if (source[i] === (legacy ? "[" : "(")) depth++;
      if (source[i] === (legacy ? "]" : ")") && --depth < 0) uncertain();
      i++;
    }
    uncertain();
  }
  function expansion(quoted = false) {
    if (!quoted && starts("$" + "'")) { i++; quote("ansi"); }
    else if (!quoted && starts("$\"")) { i++; quote('"'); }
    else if (starts("${")) parameter(quoted);
    else if (starts("$((")) arithmetic(3);
    else if (starts("$[")) arithmetic(2, true);
    else if (starts("$(")) { i += 2; shell(")"); }
    else return false;
    return true;
  }
  function wordPart(quoted = false) {
    if (source[i] === "\\") escape();
    else if (!quoted && source[i] === "'") quote("'");
    else if (source[i] === "\"") quote('"');
    else if (expansion(quoted)) { /* reader consumed it */ }
    else if (source[i] === "`") backtick();
    else if (!quoted && (source[i] === "<" || source[i] === ">") && source[i + 1] === "(") {
      i += 2; shell(")");
    } else return false;
    return true;
  }
  function conditional() {
    i += 2;
    while (i < source.length) {
      logical();
      // ]] is a reserved word: embedded regex/pattern brackets are data.
      if (starts("]]") && /\s/.test(source[i - 1]) && boundary(source[i + 2])) { i += 2; return; }
      if (wordPart()) continue;
      i++;
    }
    uncertain();
  }
  function opaque(close, array = false) {
    // Arrays, subscripts and extended globs are words, not command lists.
    // Their bare & may even be invalid Bash; it must never imply a launch.
    const saved = found.length;
    let certain = true;
    i++;
    try {
      while (i < source.length) {
        logical();
        if (source[i] === close) {
          i++;
          if (!certain) found.length = saved;
          return certain;
        }
        if (wordPart()) continue;
        if (source[i] === "(") { if (!opaque(")", array)) certain = false; continue; }
        if (source[i] === "[") {
          // A bare bracket in an array word need not have a matching ].
          // Do not guess subscript grammar or recover through sibling $().
          if (array) { certain = false; i++; }
          else opaque("]");
          continue;
        }
        i++;
      }
      uncertain();
    } catch (error) {
      if (certain) throw error;
      // No certain boundary remains: the unresolved array consumes the rest.
      // Recovery must never reinterpret its case terminators as launches.
      found.length = saved;
      i = source.length;
      return false;
    }
  }

  function ansiDelimiter() {
    i += 2;
    let value = "";
    let known = true;
    const escapes = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
    while (i < source.length) {
      if (source[i] === "'") { i++; return { value: value.split("\0")[0], known }; }
      if (source[i] !== "\\") { value += source[i++]; continue; }
      i++;
      const c = source[i++];
      if (c === undefined) uncertain();
      if (c === "\n") { value += "\\\n"; continue; }
      if (c === "\\" || c === "'" || c === "\"") { value += c; continue; }
      if (Object.hasOwn(escapes, c)) { value += escapes[c]; continue; }
      const pattern = c === "x" ? /^[0-9a-fA-F]{1,2}/ : c === "u" ? /^[0-9a-fA-F]{1,4}/ : c === "U" ? /^[0-9a-fA-F]{1,8}/ : /[0-7]/.test(c) ? /^[0-7]{1,3}/ : null;
      if (pattern) {
        const offset = /[0-7]/.test(c) ? i - 1 : i;
        const digits = pattern.exec(source.slice(offset));
        if (!digits) { value += "\\" + c; continue; }
        const code = parseInt(digits[0], /[0-7]/.test(c) ? 8 : 16);
        // Non-ASCII escapes and invalid Unicode need byte/locale semantics.
        // Keep their entire heredoc opaque rather than guess a terminator.
        if (code > 127) known = false;
        else value += String.fromCodePoint(code);
        i = offset + digits[0].length;
        continue;
      }
      if (c === "c") {
        const control = source[i++];
        if (control === undefined) uncertain();
        const code = control === "?" ? 127 : control.toUpperCase().charCodeAt(0) & 31;
        if (control === "\\") known = false;
        else value += String.fromCharCode(code);
        continue;
      }
      value += "\\" + c;
    }
    uncertain();
  }
  function delimiter() {
    let value = "";
    let word = false;
    let quoted = false;
    let known = true;
    while (i < source.length) {
      logical();
      if (/[\s<>&|;()]/.test(source[i])) break;
      word = true;
      if (starts("$" + "'")) {
        quoted = true;
        const decoded = ansiDelimiter();
        value += decoded.value;
        known = known && decoded.known;
        continue;
      }
      if (starts("$\"")) { quoted = true; i++; }
      if (source[i] === "'" || source[i] === "\"") {
        quoted = true;
        const end = readQuoted(() => source, i + 1, source[i], false, (text) => { value += text; });
        if (end === null) uncertain();
        i = end;
      } else if (source[i] === "\\") {
        quoted = true;
        const escape = readEscape(source, i);
        if (!escape) uncertain();
        // logical() has already removed any backslash-newline here.
        value += escape.value;
        i = escape.end;
      } else {
        // Bash does not expand an ordinary $ in a delimiter word.
        value += source[i++];
      }
    }
    if (!word) uncertain();
    return { value, quoted, known };
  }
  function bodies(heredocs) {
    for (const { value, quoted, known, stripTabs } of heredocs) {
      if (!known) uncertain();
      let terminated = false;
      let body = "";
      while (i < source.length) {
        let line = "";
        let continued;
        do {
          const newline = source.indexOf("\n", i);
          const end = newline < 0 ? source.length : newline;
          let physical = source.slice(i, end);
          i = newline < 0 ? source.length : end + 1;
          const slashes = /\\+$/.exec(physical)?.[0].length || 0;
          continued = !quoted && newline >= 0 && slashes % 2 === 1;
          if (continued) physical = physical.slice(0, -1);
          line += physical;
        } while (continued && i < source.length);
        if ((stripTabs ? line.replace(/^\t+/, "") : line) === value) {
          terminated = true;
          break;
        }
        body += line + "\n";
      }
      if (!terminated) uncertain();
      if (!quoted) nested(body, { dataOnly: true });
    }
    heredocs.length = 0;
  }

  function caseStatement() {
    i += 4;
    // The selector is a word; substitutions in it can execute.
    while (i < source.length) {
      logical();
      if (keyword("in") && /\s/.test(source[i - 1])) { i += 2; break; }
      if (wordPart()) continue;
      i++;
    }
    while (i < source.length) {
      logical();
      if (/\s/.test(source[i])) { i++; continue; }
      if (source[i] === "#") {
        const newline = source.indexOf("\n", i);
        i = newline < 0 ? source.length : newline;
        continue;
      }
      if (keyword("esac")) { i += 4; return; }
      if (source[i] === "(") i++; // Optional pattern opener.
      let closed = false;
      while (i < source.length) {
        logical();
        if (source[i] === ")") { i++; closed = true; break; }
        if (wordPart()) continue;
        if ("?*+@!".includes(source[i]) && source[i + 1] === "(") { i++; opaque(")"); continue; }
        i++; // Pattern metacharacters, including &, are data.
      }
      if (!closed) uncertain();
      shell("case");
      if (keyword("esac")) { i += 4; return; }
      if (starts(";;&")) i += 3;
      else if (starts(";;") || starts(";&")) i += 2;
      else uncertain();
    }
    uncertain();
  }
  function shell(stop = "") {
    const heredocs = [];
    let word = false;
    let commandStart = true;
    while (i < source.length) {
      logical();
      if (i >= source.length) break;
      const c = source[i];
      if (stop === "case" && (starts(";;") || starts(";&") || (!word && commandStart && keyword("esac")))) {
        if (heredocs.length) uncertain();
        return;
      }
      if (stop && stop !== "case" && c === stop && (stop !== "}" || (!word && boundary(source[i + 1])))) {
        if (heredocs.length) uncertain();
        i++;
        return;
      }
      if (c === "#" && !word) {
        const newline = source.indexOf("\n", i);
        i = newline < 0 ? source.length : newline;
        continue;
      }
      if (c === "\\" || c === "'" || c === "\"" || c === "$" || c === "`" || ((c === "<" || c === ">") && source[i + 1] === "(")) {
        let consumed = false;
        guarded(() => { consumed = wordPart(); });
        if (consumed) { word = true; commandStart = false; continue; }
        // A dollar sign with no expansion is a normal word character.
      }
      if (!word) {
        // Both declaration forms leave a compound command in command position,
        // including inline case bodies whose ;& / ;;& are not backgrounding.
        const declaration = /^(?:[A-Za-z_][A-Za-z0-9_]*[ \t]*\([ \t]*\)|function[ \t]+[A-Za-z_][A-Za-z0-9_]*(?:[ \t]*\([ \t]*\))?(?=[\s({]))/.exec(source.slice(i));
        if (commandStart && declaration) {
          const saved = found.length;
          i += declaration[0].length;
          functionDepth++;
          try {
            while (i < source.length) {
              logical();
              if (/\s/.test(source[i])) { i++; continue; }
              if (source[i] !== "#") break;
              const newline = source.indexOf("\n", i);
              i = newline < 0 ? source.length : newline;
            }
            if (keyword("case")) caseStatement();
            else if (source[i] === "{" && boundary(source[i + 1])) { i++; shell("}"); }
            else if (starts("[[") && /\s/.test(source[i + 2] || "")) conditional();
            else if (starts("((")) arithmetic(2);
            else if (source[i] === "(") { i++; shell(")"); }
            else uncertain(); // Other compound bodies are an intentional limit.
          } catch {
            found.length = saved;
            i = source.length; // Unknown body extent: never deny from recovery.
          } finally { functionDepth--; }
          commandStart = false;
          continue;
        }
        const assignment = /^[A-Za-z_][A-Za-z0-9_]*(?:\+?=\(|\[)/.exec(source.slice(i));
        if (assignment) {
          i += assignment[0].length - 1;
          guarded(() => opaque(source[i] === "(" ? ")" : "]", source[i] === "("));
          word = true;
          continue;
        }
        if (commandStart && keyword("case")) { guarded(caseStatement); word = false; continue; }
        if (commandStart && keyword("coproc")) { found.push("coproc"); i += 6; commandStart = false; word = true; continue; }
        // These reserved words introduce another command position.
        const reserved = /^(?:time(?:[ \t]+-p)?|if|then|elif|else|while|until|do|!)(?=\s)/.exec(source.slice(i));
        if (commandStart && reserved) { i += reserved[0].length; continue; }
      }
      if ("?*+@!".includes(c) && source[i + 1] === "(") {
        i++; guarded(() => opaque(")")); word = true; continue;
      }
      if (!word && c === "{" && boundary(source[i + 1])) {
        guarded(() => { i++; shell("}"); }); word = false; continue;
      }
      if (!word && starts("[[") && /\s/.test(source[i + 2] || "")) {
        guarded(conditional); word = false; commandStart = false; continue;
      }
      if (starts("((")) { guarded(() => arithmetic(2)); word = false; commandStart = false; continue; }
      if (c === "(") { guarded(() => { i++; shell(")"); }); word = false; commandStart = false; continue; }
      if (c === ")" || (!word && c === "}" && boundary(source[i + 1]))) {
        // Unmatched closers are unresolved only in this segment.
        i++; recover(i); word = false; continue;
      }
      if (starts("<<<")) { i += 3; word = false; continue; }
      if (starts("<<")) {
        guarded(() => {
          i += 2;
          const stripTabs = source[i] === "-";
          if (stripTabs) i++;
          while (source[i] === " " || source[i] === "\t") i++;
          heredocs.push({ ...delimiter(), stripTabs });
        });
        word = true;
        continue;
      }
      const operator = /^(?:&&|&>>?|[<>]&|\|&)/.exec(source.slice(i, i + 3));
      if (operator) {
        i += operator[0].length; word = false;
        if (operator[0] === "&&" || operator[0] === "|&") commandStart = true;
        continue;
      }
      if (c === "&") found.push("&");
      i++;
      if (c === "\n" && heredocs.length) {
        // A missing terminator makes the remaining body literal/unknown;
        // it cannot erase an already classified command-list operator.
        try { bodies(heredocs); }
        catch { i = source.length; }
        heredocs.length = 0;
      }
      if (/[\n;&|]/.test(c)) commandStart = true;
      else if (!/\s/.test(c)) commandStart = false;
      word = !/[\s;&|<>()]/.test(c);
    }
    if (stop || heredocs.length) uncertain();
  }

  if (dataOnly) {
    // Heredoc quotes and bare & are literal. Only executable expansions and
    // backticks enter shell context; backslash can quote their opening byte.
    while (i < source.length) {
      if (source[i] === "\\" && "$`\\".includes(source[i + 1] || "\0")) { i += 2; continue; }
      if (source[i] === "$") { guarded(() => { if (!expansion(true)) i++; }); continue; }
      if (source[i] === "`") { guarded(backtick); continue; }
      i++;
    }
  } else {
    // No outer catch may erase detections from earlier complete segments.
    try { shell(); } catch { /* Incomplete queued heredoc at EOF. */ }
  }
  return found;
}
