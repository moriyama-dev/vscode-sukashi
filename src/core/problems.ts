// Reads file names and line numbers out of what OpenSCAD prints, so that the
// editor can underline the line.

import path from 'node:path';

export interface Problem {
  /** Absolute path of the file the message is about. */
  file: string;
  /** Line number, counted from 1. */
  line: number;
  severity: 'error' | 'warning';
  message: string;
}

// ERROR: Parser error: syntax error in file model.scad, line 12
// WARNING: Ignoring unknown variable 'x' in file lib/util.scad, line 3
const LOCATED =
  /^(?:(ERROR|WARNING|DEPRECATED|UI-WARNING|FONT-WARNING|TRACE):\s*)?(.*?),? in file (.+?), line (\d+)\s*$/;

/**
 * @param text what the engine printed, one message per line
 * @param modelFile the model that was built; relative file names are taken from its folder
 * @param fallback the severity of a line that does not say what it is
 */
export function parseProblems(text: string, modelFile: string, fallback: Problem['severity']): Problem[] {
  const problems: Problem[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const match = LOCATED.exec(line.trim());
    if (!match || match[1] === 'TRACE') {
      continue;
    }
    const severity = match[1] === 'ERROR' ? 'error' : match[1] ? 'warning' : fallback;
    const file = path.resolve(path.dirname(modelFile), match[3]);
    const problem: Problem = { file, line: Number(match[4]), severity, message: match[2] || line.trim() };
    const key = `${problem.file}\n${problem.line}\n${problem.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      problems.push(problem);
    }
  }
  return problems;
}
