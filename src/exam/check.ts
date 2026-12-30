import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join, posix } from "node:path";

import ts from "typescript";

import { graderFiles, loadCases, type ExamCase } from "./case.ts";
import { applyPatch, closedCopy, isTestPath, missingObjects, placeFiles, removeCopy, runGrader, type Copy } from "./copy.ts";
import { ExamError, git, readJson, tryGit, writeAtomically } from "./proc.ts";

/**
 * `agentctl exam check [<case>]`: a case counts only when its grader fails at the start state and passes on the known
 * answer, run the way a run grades (a closed copy, the answer's changes to files that are not tests, the grader's files).
 * The outcome is kept in `<state dir>/exam/checks.json` by the case's digest; `exam run` uses only cases that passed.
 */

export interface CheckResult {
  id: string;
  ok: boolean;
  why: string;
  digest: string;
  at: string;
}

/** The digest of a case: its case.yaml and its grader's files, so that an edited case is checked again. */
export const caseDigest = (examCase: ExamCase): string => {
  const hash = createHash("sha256").update(readFileSync(join(examCase.dir, "case.yaml")));
  for (const file of graderFiles(examCase)) hash.update(`\0${file.path}\0`).update(readFileSync(file.source));
  return hash.digest("hex");
};

const checksPath = (stateDir: string): string => join(stateDir, "exam", "checks.json");

export const readChecks = (stateDir: string): Record<string, CheckResult> => readJson<Record<string, CheckResult>>(checksPath(stateDir)) ?? {};

/** Whether the case's current form passed its check; the reason when not. */
export const checkedOk = (stateDir: string, examCase: ExamCase): string | null => {
  const found = readChecks(stateDir)[examCase.id];
  if (found === undefined || found.digest !== caseDigest(examCase)) return `not checked in this form: agentctl exam check ${examCase.id}`;
  return found.ok ? null : `its check failed: ${found.why}`;
};

/** The answer's changes to files that are not tests, as a run applies a model's. */
const answerPatch = (checkout: string, from: string, to: string, graderPaths: readonly string[]): string => {
  const paths = git(checkout, ["diff", "--name-only", "--no-renames", from, to]).split("\n").filter((path) => path && !isTestPath(path, graderPaths));
  return paths.length === 0 ? "" : git(checkout, ["diff", "--binary", "--no-renames", from, to, "--", ...paths]);
};

const parse = (path: string, text: string): ts.SourceFile => ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind): boolean => ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((one) => one.kind === kind) ?? false);

const bindingNames = (name: ts.BindingName, into: Set<string>): void => {
  if (ts.isIdentifier(name)) into.add(name.text);
  else for (const element of name.elements) if (!ts.isOmittedExpression(element)) bindingNames(element.name, into);
};

/**
 * The names an ES module exports, read by the compiler's parser; an empty set when it exports none (`export {}`). Null when
 * it cannot say: a whole module re-exported, `export =`, or no ES import or export at all (CommonJS or a script).
 */
const exportedNames = (path: string, text: string): Set<string> | null => {
  const statements = parse(path, text).statements;
  const esm = statements.some((one) => ts.isImportDeclaration(one) || ts.isExportDeclaration(one) || ts.isExportAssignment(one) || hasModifier(one, ts.SyntaxKind.ExportKeyword));
  if (!esm) return null;
  const names = new Set<string>();
  for (const statement of statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause === undefined) return null;
      if (ts.isNamespaceExport(statement.exportClause)) names.add(statement.exportClause.name.text);
      else for (const element of statement.exportClause.elements) names.add(element.name.text);
    } else if (ts.isExportAssignment(statement)) {
      if (statement.isExportEquals) return null;
      names.add("default");
    } else if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      if (hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) names.add("default");
      else if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) bindingNames(declaration.name, names);
      else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name !== undefined) names.add(statement.name.text);
      else if ((ts.isModuleDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) && ts.isIdentifier(statement.name)) names.add(statement.name.text);
    }
  }
  return names;
};

/** How often a file declares `name` anywhere: a parameter, a variable, a function, a class, an import. */
const declarations = (file: ts.SourceFile, name: string): number => {
  let count = 0;
  const visit = (node: ts.Node): void => {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node) || ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isImportClause(node) ||
      ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportEqualsDeclaration(node) || ts.isEnumDeclaration(node))
      && node.name !== undefined && ts.isIdentifier(node.name) && node.name.text === name) count += 1;
    ts.forEachChild(node, visit);
  };
  visit(file);
  return count;
};

/**
 * The names a grader takes at run time from each relative module: its named imports (not type-only ones, which a run
 * erases), and the properties it reads of a namespace import whose name nothing else in the file declares.
 */
const importedNames = (path: string, text: string): { specifier: string; names: string[] }[] => {
  const file = parse(path, text);
  const out: { specifier: string; names: string[] }[] = [];
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !/^\.{1,2}\//.test(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause === undefined || clause.namedBindings === undefined) continue;
    const bindings = clause.namedBindings;
    const names: string[] = [];
    if (clause.isTypeOnly) {
      // Erased by a run: it asks the module for nothing.
    } else if (ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) if (!element.isTypeOnly) names.push((element.propertyName ?? element.name).text);
    } else if (declarations(file, bindings.name.text) === 1) {
      const namespace = bindings.name.text;
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === namespace) names.push(node.name.text);
        ts.forEachChild(node, visit);
      };
      visit(file);
    }
    out.push({ specifier: statement.moduleSpecifier.text, names });
  }
  return out;
};

/** The files a relative import may load, as Node and the TypeScript compiler resolve it. */
const resolutions = (path: string): string[] => {
  const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
  if (/\.[cm]?[jt]sx?$/.test(path)) {
    const swap: Record<string, string[]> = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };
    const extension = /\.[cm]?[jt]sx?$/.exec(path)![0];
    return [path, ...(swap[extension] ?? []).map((one) => path.slice(0, -extension.length) + one)];
  }
  return [path, ...extensions.map((one) => `${path}${one}`), ...extensions.map((one) => `${path}/index${one}`)];
};

/**
 * What a build case's grader certainly needs from the project by a name the request does not name: a model cannot guess
 * a name, so such a case would grade the guess. Only what it can say for certain, since leaving a case in costs less than
 * taking a good one out: a name an ES module at the start does not export, read by the compiler's parser (a comment or a
 * string never counts), when exactly one file answers the import; a module the start lacks and the answer adds, by its path.
 */
export const unnamedImports = (examCase: ExamCase, checkout: string): string[] => {
  const provided = new Set(examCase.grader.files);
  const missing = new Set<string>();
  // A whole word of the request, so that `val` is not named by "value".
  const named = (text: string): boolean => new RegExp(`(?<![\\w$])${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`).test(examCase.request);
  const at = (commit: string, path: string): string | null => tryGit(checkout, ["show", `${commit}:${path}`]);
  for (const file of graderFiles(examCase)) {
    if (!/\.[cm]?[jt]sx?$/.test(file.path)) continue;
    for (const { specifier, names } of importedNames(file.path, readFileSync(file.source, "utf8"))) {
      const path = posix.normalize(posix.join(posix.dirname(file.path), specifier));
      if (provided.has(path)) continue;
      const found = resolutions(path).flatMap((one) => {
        const text = at(examCase.start, one);
        return text === null ? [] : [{ one, text }];
      });
      if (found.length === 0) {
        // A module neither commit has is made by the setup, not by the model.
        const added = resolutions(path).some((one) => at(examCase.answer!, one) !== null);
        if (added && !named(path) && !named(path.replace(/\.[cm]?[jt]sx?$/, ""))) missing.add(path);
        continue;
      }
      if (found.length > 1) continue;
      const exported = exportedNames(found[0]!.one, found[0]!.text);
      if (exported === null) continue;
      for (const name of names) if (!exported.has(name) && !named(name)) missing.add(name);
    }
  }
  return [...missing].sort();
};

export const checkCase = async (examCase: ExamCase, checkout: string, workDir: string, now: () => Date = () => new Date()): Promise<CheckResult> => {
  const digest = caseDigest(examCase);
  const result = (ok: boolean, why: string): CheckResult => ({ id: examCase.id, ok, why, digest, at: now().toISOString() });
  if (examCase.answer === null) return result(false, "its fix is not merged yet");
  const missing = missingObjects(checkout, [examCase.start, examCase.answer, ...(examCase.grade === "review" ? [examCase.base] : [])]);
  if (missing.length > 0) {
    return result(false, `ungradeable: ${checkout} lacks ${missing.length} objects of the case's commits (a partial clone?), and the exam fetches nothing into it`);
  }
  if (examCase.grade === "build") {
    const unnamed = unnamedImports(examCase, checkout);
    if (unnamed.length > 0) return result(false, `the request does not name what its grader imports: ${unnamed.join(", ")}`);
  }
  // A check always runs afresh: the job files of an earlier one would otherwise answer for it.
  rmSync(join(workDir, examCase.id), { recursive: true, force: true });
  const name = basename(examCase.repository);
  const grade = async (label: string, copy: Copy) => {
    try {
      placeFiles(copy, graderFiles(examCase));
      return await runGrader(copy, examCase.setup, examCase.grader.command, examCase.grader.minutes, join(workDir, examCase.id, label));
    } finally {
      removeCopy(copy);
    }
  };
  const start = await grade("start", closedCopy({ checkout, name, commit: examCase.start }));
  if (start.broken !== null) return result(false, `at the start the grader cannot run: ${start.broken}`);
  if (start.passed) return result(false, "the grader passes at the start state");
  let answerCopy: Copy;
  if (examCase.grade === "build") {
    answerCopy = closedCopy({ checkout, name, commit: examCase.start });
    const refused = applyPatch(answerCopy, answerPatch(checkout, examCase.start, examCase.answer, examCase.grader.files));
    if (refused !== null) {
      removeCopy(answerCopy);
      return result(false, `the answer does not apply to the start: ${refused}`);
    }
  } else {
    answerCopy = closedCopy({ checkout, name, commit: examCase.answer });
  }
  const answer = await grade("answer", answerCopy);
  if (answer.broken !== null) return result(false, `on the answer the grader cannot run: ${answer.broken}`);
  if (!answer.passed) return result(false, `the grader fails on the known answer: ${answer.tail.trim().split("\n").slice(-4).join(" / ").slice(0, 400)}`);
  return result(true, `fails at the start, passes on the answer (${start.seconds + answer.seconds} s)`);
};

export const runCheck = async (input: {
  stateDir: string; casesDir: string; caseId: string | null; checkout: (repository: string) => string | null; out: (line: string) => void;
}): Promise<CheckResult[]> => {
  const { cases, problems } = loadCases(input.casesDir);
  for (const problem of problems) input.out(`left out: ${problem}`);
  const chosen = input.caseId === null ? cases : cases.filter((one) => one.id === input.caseId);
  if (chosen.length === 0) throw new ExamError(input.caseId === null ? "no cases" : `no such case: ${input.caseId}`);
  const workDir = join(input.stateDir, "exam", "checks");
  mkdirSync(workDir, { recursive: true });
  const results: CheckResult[] = [];
  for (const examCase of chosen) {
    const checkout = input.checkout(examCase.repository);
    const result = checkout === null
      ? { id: examCase.id, ok: false, why: `no checkout of ${examCase.repository} on this Mac`, digest: caseDigest(examCase), at: new Date().toISOString() }
      : await checkCase(examCase, checkout, workDir).catch((error: unknown) => ({
        id: examCase.id, ok: false, why: error instanceof Error ? error.message : String(error), digest: caseDigest(examCase), at: new Date().toISOString(),
      }));
    // Recorded case by case, so that a stopped check keeps what it found.
    writeAtomically(checksPath(input.stateDir), JSON.stringify({ ...readChecks(input.stateDir), [examCase.id]: result }, null, 2));
    input.out(`${examCase.id}: ${result.ok ? "counts" : "left out"}: ${result.why}`);
    results.push(result);
  }
  input.out(`${results.filter((one) => one.ok).length} of ${results.length} cases count`);
  return results;
};

