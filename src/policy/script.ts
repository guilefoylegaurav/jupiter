/**
 * Scripts that are never offered for approval, because they leave the app's own scripting
 * commands for a shell, simulated input or secrets. Only a first filter: a script can hide
 * what it does. Ask mode shows each one to the user; in Auto mode this is the only check.
 */
import type { ScriptLanguage } from "../helper/models.js";

const TERMINALS =
  "terminal|iterm2?|ghostty|warp|alacritty|kitty|wezterm|hyper|com\\.apple\\.terminal|com\\.googlecode\\.iterm2|com\\.mitchellh\\.ghostty|dev\\.warp\\.[\\w.-]+|org\\.alacritty|net\\.kovidgoyal\\.kitty|com\\.github\\.wez\\.wezterm|co\\.zeit\\.hyper";
const REFUSED: ReadonlyArray<[pattern: RegExp, why: string]> = [
  [/do ?shell ?script|\bdo ?script\b|osascript|sysoexec/iu, "it runs shell commands"],
  [
    new RegExp(
      `\\bapp(?:lication)?\\s*(?:id\\s*)?\\(?\\s*["'\`](?:${TERMINALS})(?:\\.app)?["'\`]`,
      "iu",
    ),
    "it controls a terminal",
  ],
  [
    /system events|com\.apple\.systemevents|\bkeystroke\b|\bkey code\b/iu,
    "it simulates input or controls other apps' windows",
  ],
  [
    /ObjC\.|\$\s*(?:\.\s*\w|[([])|use framework|\brun script\b|\bload script\b|\beval\s*\(/iu,
    "it loads other code",
  ],
  // Case matters here: `function (` is ordinary JavaScript.
  [/\bFunction\s*\(/u, "it loads other code"],
  [/administrator privileges|keychain/iu, "it handles passwords or admin rights"],
];

const DOCUMENT = "(?:document|window|workbook|presentation)";
const PLACE =
  "(?:front|frontmost|first|second|third|fourth|fifth|last|middle|active|current|some|\\d+(?:st|nd|rd|th))";
/** Ways to pick a document by its place in the app's list, which need not be the selected one. */
const POSITIONAL = [
  `\\b${PLACE} ${DOCUMENT}\\b`,
  `\\b${DOCUMENT} (?:index )?-?\\d`,
  `\\bitem -?\\d+ of \\(? ?(?:every ${DOCUMENT}|${DOCUMENT}s)\\b`,
  `\\b(?:close|delete|save) \\(? ?(?:(?:every|all) ${DOCUMENT}|${DOCUMENT}s\\b)`,
  `\\b${DOCUMENT}s(?:\\(\\))? ?(?:\\[ ?-?\\d|\\. ?(?:at|first|last)\\b)`,
].map((pattern) => new RegExp(pattern, "iu"));

/** Text a script only writes, such as "the first document", names no target. */
const LITERALS: Record<ScriptLanguage, RegExp> = {
  applescript: /"(?:\\.|[^"\\])*"/gu,
  // A template that computes something is left in, because that part is code.
  javascript: /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\$])*`/gu,
};

/** True when a script could reach a document other than the one the agent has in mind. */
export function picksByPosition(source: string, language: ScriptLanguage): boolean {
  const code = source.replace(LITERALS[language], '""').replace(/[\s¬]+/gu, " ");
  return POSITIONAL.some((pattern) => pattern.test(code));
}

/** Why a script may not run at all, or null. */
export function refusedScript(source: string): string | null {
  // AppleScript's ¬ continues a line, so words can be split across lines.
  const flat = source.replace(/[\s¬]+/gu, " ");
  return REFUSED.find(([pattern]) => pattern.test(flat))?.[1] ?? null;
}
