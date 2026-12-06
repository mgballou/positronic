import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'

const recapSource = readFileSync(new URL('../src/recap.ts', import.meta.url), 'utf8')
const statusSource = readFileSync(new URL('../../../apps/cli/src/status.ts', import.meta.url), 'utf8')
/** Every top-level field of `RunState`, read from `event.ts` so the list cannot drift from the type. */
function runStateFieldNames(): ReadonlySet<string> {
  const source = readFileSync(new URL('../src/event.ts', import.meta.url), 'utf8')
  const file = ts.createSourceFile('event.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const names = new Set<string>()
  file.forEachChild((node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === 'RunState' && ts.isTypeLiteralNode(node.type)) {
      for (const member of node.type.members) {
        if (ts.isPropertySignature(member) && ts.isIdentifier(member.name)) names.add(member.name.text)
      }
    }
  })
  return names
}
const runStateFields = runStateFieldNames()
/** Functions whose first parameter is run state, so `Parameters<typeof f>[0]` is `RunState` by another name. */
const runStateParameterFunctions = new Set(['readModelForRecap', 'recapFactsFor', 'recapDataFor', 'readModelOf', 'queueView', 'spendFor', 'decide'])
/** Functions that return run state. */
const runStateReturnFunctions = new Set(['reduce', 'EMPTY_RUN_STATE', 'replay', 'replayLines'])
/** Imports that read or build run state. A consumer must get that through `read-model.ts`. */
const runStateReaders = [
  'queueView', 'spendFor', 'replay', 'replayLines', 'reduce', 'EMPTY_RUN_STATE', 'completionOf', 'groundedNotice', 'headroom', 'decide',
  'readContinuation', 'applyInputs', 'observeRunningTasks',
]
/** Modules that hand back run state. A consumer reaches it through `read-model.ts`, so any import from them is a bypass. */
const runStateSources = ['/daemon/src/', '@positronic/store']
/** The only callees a consumer may hand run state to. */
const runStateSinks = new Set(['readModelForRecap'])
const runStateShapeFields = new Set([
  'runId', 'lane', 'phase', 'zone', 'rate', 'seedRate', 'calibration', 'samples', 'ceiling', 'deadline',
  'concurrency', 'taskKind', 'pools', 'poolReadings', 'taskAgents', 'idleSpan', 'refill', 'recapWait',
  'queue', 'owed', 'started', 'sentinels', 'abandoned', 'heldRows', 'openDecisions', 'faults', 'running',
])

function localTypeAliases(file: ts.SourceFile): ReadonlyMap<string, readonly ts.Node[]> {
  const aliases = new Map<string, ts.Node[]>()
  const add = (name: string, node: ts.Node): void => { aliases.set(name, [...aliases.get(name) ?? [], node]) }
  const visit = (node: ts.Node): void => {
    if (ts.isTypeAliasDeclaration(node)) add(node.name.text, node.type)
    if (ts.isInterfaceDeclaration(node)) add(node.name.text, node)
    if (ts.isTypeParameterDeclaration(node) && node.constraint !== undefined) add(node.name.text, node.constraint)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return aliases
}

function hasRunStateType(
  node: ts.Node | undefined,
  aliases: ReadonlyMap<string, readonly ts.Node[]>,
  seenAliases = new Set<string>(),
  structural = true,
): boolean {
  if (node === undefined) return false
  if (ts.isIdentifier(node) && node.text === 'RunState') return true
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
    const name = node.typeName.text
    if (name === 'RunState') return true
    const query = node.typeArguments?.[0]
    if (query !== undefined && ts.isTypeQueryNode(query) && ts.isIdentifier(query.exprName)) {
      const target = query.exprName.text
      if (name === 'Parameters' && runStateParameterFunctions.has(target)) return true
      if (name === 'ReturnType' && runStateReturnFunctions.has(target)) return true
    }
    const argumentsHaveRunState = node.typeArguments?.some((argument) => hasRunStateType(argument, aliases, seenAliases, false)) ?? false
    const declarations = aliases.get(name)
    if (declarations !== undefined && !seenAliases.has(name)) {
      return argumentsHaveRunState
        || declarations.some((declaration) => hasRunStateType(declaration, aliases, new Set(seenAliases).add(name), structural))
    }
    return argumentsHaveRunState
  }
  if (ts.isTypeLiteralNode(node) || ts.isInterfaceDeclaration(node)) {
    const properties = node.members.filter(ts.isPropertySignature)
    const members = properties.flatMap((member) =>
      member.name !== undefined && ts.isIdentifier(member.name) ? [member.name.text] : [])
    if (structural && (members.some((name) => runStateShapeFields.has(name))
      || (members.length > 0 && members.every((name) => runStateFields.has(name))))) return true
    return properties.some((member) => hasRunStateType(member.type, aliases, seenAliases, false))
  }
  return node.getChildren().some((child) => hasRunStateType(child, aliases, seenAliases, structural))
}

function addBindingNames(name: ts.BindingName, names: Set<string>): void {
  if (ts.isIdentifier(name)) {
    names.add(name.text)
    return
  }
  for (const element of name.elements) {
    if (ts.isOmittedExpression(element)) continue
    addBindingNames(element.name, names)
  }
}

function localFunctionParameters(file: ts.SourceFile): ReadonlyMap<string, readonly ts.ParameterDeclaration[]> {
  const parameters = new Map<string, readonly ts.ParameterDeclaration[]>()
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) parameters.set(node.name.text, node.parameters)
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      parameters.set(node.name.text, node.initializer.parameters)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return parameters
}

function localFunctionReturns(file: ts.SourceFile): ReadonlyMap<string, readonly ts.Expression[]> {
  const returns = new Map<string, ts.Expression[]>()
  const addReturns = (name: string, body: ts.ConciseBody): void => {
    const expressions = returns.get(name) ?? []
    if (!ts.isBlock(body)) {
      expressions.push(body)
      returns.set(name, expressions)
      return
    }
    const visit = (node: ts.Node): void => {
      if ((ts.isReturnStatement(node) || ts.isYieldExpression(node)) && node.expression !== undefined) expressions.push(node.expression)
      ts.forEachChild(node, visit)
    }
    visit(body)
    returns.set(name, expressions)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.body !== undefined) {
      addReturns(node.name.text, node.body)
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      addReturns(node.name.text, node.initializer.body)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return returns
}

const assignmentOperators = [
  ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]

function addAssignmentTargets(target: ts.Expression, names: Set<string>): void {
  if (ts.isIdentifier(target)) names.add(target.text)
  else if (ts.isArrayLiteralExpression(target)) {
    for (const element of target.elements) addAssignmentTargets(ts.isSpreadElement(element) ? element.expression : element, names)
  } else if (ts.isObjectLiteralExpression(target)) {
    for (const property of target.properties) {
      if (ts.isShorthandPropertyAssignment(property)) names.add(property.name.text)
      else if (ts.isPropertyAssignment(property)) addAssignmentTargets(property.initializer, names)
      else if (ts.isSpreadAssignment(property)) addAssignmentTargets(property.expression, names)
    }
  } else if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    addAssignmentTargets(target.left, names)
  }
}

function seedRunStateBindings(
  file: ts.SourceFile,
  runStateValues: Set<string>,
  helperParameters: ReadonlyMap<string, readonly ts.ParameterDeclaration[]>,
  aliases: ReadonlyMap<string, readonly ts.Node[]>,
  isTainted: (node: ts.Expression | undefined) => boolean,
): void {
  const visit = (node: ts.Node): void => {
    if (ts.isParameter(node)) {
      if (ts.isIdentifier(node.name) && (['run', 'state'].includes(node.name.text) || hasRunStateType(node.type, aliases))) {
        runStateValues.add(node.name.text)
      } else if (!ts.isIdentifier(node.name) && hasRunStateType(node.type, aliases)) {
        addBindingNames(node.name, runStateValues)
      }
    }
    if (ts.isParameter(node) && isTainted(node.initializer)) addBindingNames(node.name, runStateValues)
    if (ts.isVariableDeclaration(node)) {
      if (hasRunStateType(node.type, aliases)) addBindingNames(node.name, runStateValues)
      if (ts.isIdentifier(node.name) && isTainted(node.initializer)) runStateValues.add(node.name.text)
      if (!ts.isIdentifier(node.name) && isTainted(node.initializer)) addBindingNames(node.name, runStateValues)
    }
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer) && isTainted(node.expression)) {
      for (const declaration of node.initializer.declarations) addBindingNames(declaration.name, runStateValues)
    }
    if (ts.isBinaryExpression(node) && assignmentOperators.includes(node.operatorToken.kind) && isTainted(node.right)) {
      addAssignmentTargets(node.left, runStateValues)
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const parameters = helperParameters.get(node.expression.text) ?? []
      node.arguments.forEach((argument, index) => {
        const parameter = parameters[index]
        if (parameter !== undefined && isTainted(argument)) addBindingNames(parameter.name, runStateValues)
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
}

function taintChecker(
  runStateValues: ReadonlySet<string>,
  helperReturns: ReadonlyMap<string, readonly ts.Expression[]>,
): (node: ts.Expression | undefined) => boolean {
    const isTainted = (node: ts.Expression | undefined, seenCalls = new Set<string>()): boolean => {
    if (node === undefined) return false
    if (ts.isIdentifier(node)) return runStateValues.has(node.text)
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) {
      return isTainted(node.expression, seenCalls)
    }
    if (ts.isSatisfiesExpression(node)) return isTainted(node.expression, seenCalls)
    if (ts.isConditionalExpression(node)) return isTainted(node.whenTrue, seenCalls) || isTainted(node.whenFalse, seenCalls)
    if (ts.isBinaryExpression(node) && [
      ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.CommaToken,
    ].includes(node.operatorToken.kind)) return isTainted(node.left, seenCalls) || isTainted(node.right, seenCalls)
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.some((element) => isTainted(ts.isSpreadElement(element) ? element.expression : element, seenCalls))
    }
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.some((property) => {
        if (ts.isPropertyAssignment(property)) return isTainted(property.initializer, seenCalls)
        if (ts.isShorthandPropertyAssignment(property)) return runStateValues.has(property.name.text)
        return ts.isSpreadAssignment(property) && isTainted(property.expression, seenCalls)
      })
    }
    if (ts.isPropertyAccessExpression(node)) return isTainted(node.expression, seenCalls)
    if (ts.isElementAccessExpression(node)) return isTainted(node.expression, seenCalls)
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && !seenCalls.has(node.expression.text)) {
      const name = node.expression.text
      const expressions = helperReturns.get(name) ?? []
      const nextSeenCalls = new Set(seenCalls).add(name)
      return expressions.some((expression) => isTainted(expression, nextSeenCalls))
    }
    return false
  }
  return (node) => isTainted(node)
}

/**
 * A function type, method signature or call signature whose parameter holds run state, or a local generic given run state as a
 * type argument (`Section<Night>`): the callback's own parameter names escape the name rules.
 */
function isRunStateFunctionType(node: ts.Node, aliases: ReadonlyMap<string, readonly ts.Node[]>): boolean {
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && aliases.has(node.typeName.text)) {
    return node.typeArguments?.some((argument) => hasRunStateType(argument, aliases, new Set(), false)) ?? false
  }
  return (ts.isFunctionTypeNode(node) || ts.isMethodSignature(node) || ts.isCallSignatureDeclaration(node) || ts.isConstructorTypeNode(node))
    && node.parameters.some((parameter) => hasRunStateType(parameter.type, aliases))
}

function isDestructuringAssignment(node: ts.Node): node is ts.BinaryExpression {
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && (ts.isObjectLiteralExpression(node.left) || ts.isArrayLiteralExpression(node.left))
}

function runStateReadViolations(source: string, fileName: string): readonly string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const violations: string[] = []
  const runStateValues = new Set<string>()
  const helperParameters = localFunctionParameters(file)
  const helperReturns = localFunctionReturns(file)
  const aliases = localTypeAliases(file)

  const isTainted = taintChecker(runStateValues, helperReturns)

  let previousSize = -1
  while (previousSize !== runStateValues.size) {
    previousSize = runStateValues.size
    seedRunStateBindings(file, runStateValues, helperParameters, aliases, isTainted)
  }

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const eventImport = node.moduleSpecifier.text.endsWith('/event.js') || node.moduleSpecifier.text === './event.js'
        || runStateSources.some((source) => node.moduleSpecifier.getText(file).includes(source))
      const bindings = node.importClause?.namedBindings
      const stateReaderImport = bindings !== undefined && (ts.isNamedImports(bindings)
        ? bindings.elements.some(({ name, propertyName }) =>
          runStateReaders.includes((propertyName ?? name).text))
        : ts.isNamespaceImport(bindings) && node.moduleSpecifier.text === '@positronic/deciding')
      const runStateTypeImport = bindings !== undefined && ts.isNamedImports(bindings)
        && bindings.elements.some(({ name, propertyName }) => (propertyName ?? name).text === 'RunState')
      if (runStateTypeImport || (!node.importClause?.isTypeOnly && (eventImport || stateReaderImport))) {
        violations.push(`run-state module import: ${node.moduleSpecifier.text}`)
      }
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const moduleSpecifier = node.arguments[0]
      const name = moduleSpecifier !== undefined && ts.isStringLiteral(moduleSpecifier)
        ? moduleSpecifier.text
        : 'computed'
      violations.push(`dynamic module import: ${name}`)
    }
    if (ts.isNewExpression(node)) {
      violations.push(...(node.arguments ?? []).filter((a) => isTainted(a)).map((a) => `run state passed to new ${node.expression.getText(file)}: ${a.getText(file)}`))
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const parameters = helperParameters.get(node.expression.text) ?? []
      node.arguments.forEach((argument, index) => {
        const parameter = parameters[index]
        if (parameter !== undefined && !ts.isIdentifier(parameter.name) && isTainted(argument)) {
          violations.push(`destructured run-state parameter: ${parameter.name.getText(file)}`)
        }
      })
    }
    if (ts.isCallExpression(node) && node.expression.kind !== ts.SyntaxKind.ImportKeyword) {
      const callee = node.expression
      const local = ts.isIdentifier(callee) && helperParameters.has(callee.text)
      const sink = ts.isIdentifier(callee) && runStateSinks.has(callee.text)
      if (!local && !sink) {
        for (const argument of node.arguments) {
          if (isTainted(argument)) violations.push(`run state passed to ${callee.getText(file)}: ${argument.getText(file)}`)
        }
      }
    }
    if (ts.isParameter(node) && !ts.isIdentifier(node.name) && hasRunStateType(node.type, aliases)) {
      violations.push(`destructured run-state parameter: ${node.name.getText(file)}`)
    }
    if (ts.isPropertyAccessExpression(node) && isTainted(node.expression)) {
      violations.push(`direct run-state read: ${node.getText(file)}`)
    }
    if (ts.isElementAccessExpression(node) && isTainted(node.expression)) {
      violations.push(`direct run-state read: ${node.getText(file)}`)
    }
    if (ts.isVariableDeclaration(node) && !ts.isIdentifier(node.name) && isTainted(node.initializer)) {
      violations.push(`destructured run-state read: ${node.name.getText(file)}`)
    }
    if (isRunStateFunctionType(node, aliases)) violations.push(`run-state function type: ${node.getText(file)}`)
    if (isDestructuringAssignment(node) && isTainted(node.right)) violations.push(`destructured run-state read: ${node.left.getText(file)}`)
    if (ts.isSpreadAssignment(node) && isTainted(node.expression)) {
      violations.push(`spread run-state read: ${node.expression.getText(file)}`)
    }
    ts.forEachChild(node, visit)
  }

  visit(file)
  return violations
}

describe('read-model boundary guard', () => {
  it('keeps recap and status free of direct run-state reads', () => {
    expect(runStateReadViolations(recapSource, 'recap.ts')).toEqual([])
    expect(runStateReadViolations(statusSource, 'status.ts')).toEqual([])
  })

  it('rejects a planted direct read in either consumer', () => {
    const plantedRecap = `${recapSource}\nfunction leaked(run: { queue: unknown }) { return run.queue }\n`
    const plantedStatus = `${statusSource}\nfunction leaked(state: { run: unknown }) { return state.run }\n`
    const plantedAlias = `${recapSource}\nfunction leaked(run: { queue: unknown }) { const alias = run; return alias.queue }\n`
    const plantedDestructure = `${statusSource}\nfunction leaked(state: { run: unknown }) { const { run: leakedRun } = state; return leakedRun }\n`
    const plantedParameter = `${recapSource}\nfunction leaked({ queue }: RunState) { return queue }\n`
    const plantedStatusImport = `${statusSource}\nimport { queueView } from '@positronic/deciding'\n`
    const plantedAliasedImport = `${statusSource}\nimport { queueView as qv } from '@positronic/deciding'\n`
    const plantedRunStateTypeAlias = `${statusSource}\nimport type { RunState as RS } from '@positronic/deciding'\nfunction leaked(s: RS) { return s.queue }\n`
    const plantedNamespaceImport = `${statusSource}\nimport * as d from '@positronic/deciding'\nfunction leaked(run: { queue: unknown }) { return d.queueView(run) }\n`
    const plantedHelper = `${recapSource}\nfunction leaked(value: { queue: unknown }) { return value.queue }\nfunction forwards(run: { queue: unknown }) { return leaked(run) }\n`
    const plantedHelperReturn = `${recapSource}\nfunction identity(value: { queue: unknown }) { return value }\nfunction leaked(run: { queue: unknown }) { return identity(run).queue }\n`
    const plantedArbitraryRecapParameter = `${recapSource}\nfunction leaked(value: { queue: unknown }) { return value.queue }\n`
    const plantedArbitraryStatusParameter = `${statusSource}\nfunction leaked(value: { queue: unknown }) { return value.queue }\n`
    const plantedTypeAliasParameter = `${statusSource}\ntype State = { queue: unknown }; function leaked(s: State) { return s.queue }\n`
    const plantedDynamicEventImport = `${statusSource}\nasync function leaked(lines: string[], seed: unknown) { const event = await import('./event.js'); return event.replay(lines, seed) }\n`
    const plantedDynamicDecidingImport = `${recapSource}\nasync function leaked() { const deciding = await import('@positronic/deciding'); return deciding.queueView }\n`
    const plantedComputedDynamicImport = `${recapSource}\nasync function leaked(moduleName: string) { return import(moduleName) }\n`
    const plantedFaultsParameter = `${statusSource}\nfunction leaked(value: { faults: unknown[] }) { return value.faults }\n`
    const plantedFaultsTypeAlias = `${recapSource}\ntype State = { faults: unknown[] }; function leaked(s: State) { return s.faults }\n`

    expect(runStateReadViolations(plantedRecap, 'recap.ts')).toContain('direct run-state read: run.queue')
    expect(runStateReadViolations(plantedStatus, 'status.ts')).toContain('direct run-state read: state.run')
    expect(runStateReadViolations(plantedAlias, 'recap.ts')).toContain('direct run-state read: alias.queue')
    expect(runStateReadViolations(plantedDestructure, 'status.ts')).toContain('destructured run-state read: { run: leakedRun }')
    expect(runStateReadViolations(plantedParameter, 'recap.ts')).toContain('destructured run-state parameter: { queue }')
    expect(runStateReadViolations(plantedStatusImport, 'status.ts')).toContain('run-state module import: @positronic/deciding')
    expect(runStateReadViolations(plantedAliasedImport, 'status.ts')).toContain('run-state module import: @positronic/deciding')
    expect(runStateReadViolations(plantedRunStateTypeAlias, 'status.ts')).toContain('run-state module import: @positronic/deciding')
    expect(runStateReadViolations(plantedNamespaceImport, 'status.ts')).toContain('run-state module import: @positronic/deciding')
    expect(runStateReadViolations(plantedHelper, 'recap.ts')).toContain('direct run-state read: value.queue')
    expect(runStateReadViolations(plantedHelperReturn, 'recap.ts')).toContain('direct run-state read: identity(run).queue')
    expect(runStateReadViolations(plantedArbitraryRecapParameter, 'recap.ts')).toContain('direct run-state read: value.queue')
    expect(runStateReadViolations(plantedArbitraryStatusParameter, 'status.ts')).toContain('direct run-state read: value.queue')
    expect(runStateReadViolations(plantedTypeAliasParameter, 'status.ts')).toContain('direct run-state read: s.queue')
    expect(runStateReadViolations(plantedDynamicEventImport, 'status.ts')).toContain('dynamic module import: ./event.js')
    expect(runStateReadViolations(plantedDynamicDecidingImport, 'recap.ts')).toContain('dynamic module import: @positronic/deciding')
    expect(runStateReadViolations(plantedComputedDynamicImport, 'recap.ts')).toContain('dynamic module import: computed')
    expect(runStateReadViolations(plantedFaultsParameter, 'status.ts')).toContain('direct run-state read: value.faults')
    expect(runStateReadViolations(plantedFaultsTypeAlias, 'recap.ts')).toContain('direct run-state read: s.faults')
  })
})

describe('read-model boundary guard bypasses', () => {
  it('rejects planted bypasses through wrappers, nested types and interfaces', () => {
    const plantedParametersType = `${recapSource}\nfunction leaked(night: Parameters<typeof readModelForRecap>[0]) { return night.queue.length }\n`
    const plantedReturnType = `${statusSource}\nimport type { reduce } from './reduce.js'\nfunction leaked(s: ReturnType<typeof reduce>) { return s.owed }\n`
    const plantedReaderCall = `${recapSource}\nimport { completionOf } from './completion.js'\nfunction leaked(run: RunState) { return completionOf('a', [], run, 0) }\n`
    const plantedCloneCall = `${recapSource}\nfunction leaked(run: { queue: unknown }) { return structuredClone(run) }\n`
    const plantedBuilder = `${statusSource}\nimport { reduce, EMPTY_RUN_STATE } from '@positronic/deciding'\n`
    expect(runStateReadViolations(plantedParametersType, 'recap.ts')).toContain('direct run-state read: night.queue')
    expect(runStateReadViolations(plantedReturnType, 'status.ts')).toContain('direct run-state read: s.owed')
    expect(runStateReadViolations(plantedReaderCall, 'recap.ts')).toContain('run-state module import: ./completion.js')
    expect(runStateReadViolations(plantedReaderCall, 'recap.ts')).toContain('run state passed to completionOf: run')
    expect(runStateReadViolations(plantedCloneCall, 'recap.ts')).toContain('run state passed to structuredClone: run')
    expect(runStateReadViolations(plantedBuilder, 'status.ts')).toContain('run-state module import: @positronic/deciding')

    const night = 'Parameters<typeof readModelForRecap>[0]'
    const plantedWrappedObject = `${recapSource}\nfunction helper(input: { readonly run: ${night} }) { return input.run.queue }\nexport function again(run: ${night}) { return helper({ run }) }\n`
    const plantedWrappedClone = `${recapSource}\nexport function leaked(run: ${night}) { return structuredClone({ run }) }\n`
    const plantedCoalesce = `${recapSource}\nexport function leaked(run: ${night}, other?: ${night}) { const s = other ?? run; return s.queue }\n`
    const plantedConditional = `${recapSource}\nexport function leaked(run: ${night}, flag: boolean) { const s = flag ? run : run; return s.queue }\n`
    const plantedSatisfies = `${recapSource}\nexport function leaked(run: ${night}) { const s = run satisfies object; return s.queue }\n`
    const plantedArrayOf = `${recapSource}\nexport function leaked(run: ${night}) { for (const s of [run]) return s.queue }\n`
    const plantedMemberType = `${recapSource}\nexport function leaked(input: { held: ${night} }) { return input.held.queue }\n`
    const plantedTypeArgument = `${recapSource}\nexport function leaked(held: Readonly<${night}>) { return held.queue }\n`
    const plantedInterface = `${statusSource}\ninterface Held { queue: unknown }\nfunction leaked(h: Held) { return h.queue }\n`
    const plantedArrowReturn = `${recapSource}\nconst pick = (held: ${night}) => held\nexport function leaked(run: ${night}) { const s = pick(run); return s.queue }\n`
    const plantedFieldSlice = `${recapSource}\nexport function spentOf(night: { readonly spend: readonly unknown[] }) { return night.spend.length }\n`
    const plantedWeekSlice = `${statusSource}\nfunction leaked(value: { week: unknown; weekPlan: unknown }) { return value.week }\n`
    const plantedNew = `${recapSource}\nexport function leaked(run: ${night}) { for (const zz of new Set([run])) return zz.queue }\n`
    const plantedHelperPattern = `${recapSource}\nfunction pick({ spend }: { spend: unknown }) { return spend }\nexport function leaked(run: ${night}) { return { spend: pick(run) } }\n`
    const plantedDefault = `${recapSource}\nexport function leaked(run: ${night}) { const count = (zz = run) => zz.queue.length; return count() }\n`
    const plantedAssignPattern = `${recapSource}\nexport function leaked(run: ${night}) { let queue; ({ queue } = run); return queue }\n`
    const plantedGenerator = `${recapSource}\nfunction* nights(held: ${night}) { yield held }\nexport function leaked(run: ${night}) { for (const n of nights(run)) return n.queue }\n`
    const plantedSeedOnly = `${recapSource}\nfunction pick(x: { readonly when: unknown }) { return x.when }\nexport function leaked(run: ${night}) { return pick(run) }\n`
    const plantedCallSitePattern = `${recapSource}\nfunction pick({ when }: { when: unknown }) { return 0 }\nexport function leaked(run: ${night}) { return pick(run) }\n`
    const plantedDaemonImport = `${statusSource}\nimport { readContinuation } from '../../daemon/src/continuation.js'\n`
    const plantedStoreImport = `${statusSource}\nimport { FileEventLog } from '@positronic/store'\n`
    const plantedGenericConstraint = `${recapSource}\nexport function leaked<T extends ${night}>(held: T) { return held.queue }\n`
    const plantedFunctionType = `${recapSource}\nexport const queueSection: (n: ${night}) => string = (n) => String(n.queue.length)\n`
    const plantedFunctionAlias = `${recapSource}\ntype Section = (night: ${night}) => string\nexport const queueSection: Section = (x) => String(x.queue.length)\n`
    const plantedMethodSignature = `${recapSource}\ntype Night = ${night}\ntype Sections = { readonly queued: (n: Night) => number }\nexport const sections: Sections = { queued(x) { return x.queue.length } }\n`
    const plantedSameName = `${recapSource}\nexport function leaked<T extends ${night}>(held: T) { return held.queue }\nexport function firstOf<T extends string>(xs: readonly T[]) { return xs[0] }\n`
    const plantedLogicalAssign = `${recapSource}\nexport function leaked(night: ${night}) { let s; s ??= night; return s.queue }\n`
    const plantedGenericAlias = `${recapSource}\ntype Section<T> = (input: T) => string\nexport const queueSection: Section<${night}> = (x) => String(x.queue.length)\n`
    const plantedGenericInterface = `${recapSource}\ninterface Renderer<T> { render(input: T): string }\nexport const r: Renderer<${night}> = { render: (x) => String(x.queue.length) }\n`
    const plantedGenericSatisfies = `${recapSource}\ntype Section<T> = (input: T) => string\nexport const queueSection = ((x) => String(x.queue.length)) satisfies Section<${night}>\n`
    const plantedShapeOnly = `${recapSource}\nfunction leaked(value: { lane: string; whole: number }) { return value.lane }\n`
    const plantedEveryMember = `${statusSource}\nfunction leaked(value: { settled: unknown }) { return value.settled }\n`

    expect(runStateReadViolations(plantedWrappedObject, 'recap.ts')).toContain('direct run-state read: input.run.queue')
    expect(runStateReadViolations(plantedWrappedClone, 'recap.ts')).toContain('run state passed to structuredClone: { run }')
    expect(runStateReadViolations(plantedCoalesce, 'recap.ts')).toContain('direct run-state read: s.queue')
    expect(runStateReadViolations(plantedConditional, 'recap.ts')).toContain('direct run-state read: s.queue')
    expect(runStateReadViolations(plantedSatisfies, 'recap.ts')).toContain('direct run-state read: s.queue')
    expect(runStateReadViolations(plantedArrayOf, 'recap.ts')).toContain('direct run-state read: s.queue')
    expect(runStateReadViolations(plantedMemberType, 'recap.ts')).toContain('direct run-state read: input.held.queue')
    expect(runStateReadViolations(plantedTypeArgument, 'recap.ts')).toContain('direct run-state read: held.queue')
    expect(runStateReadViolations(plantedInterface, 'status.ts')).toContain('direct run-state read: h.queue')
    expect(runStateReadViolations(plantedArrowReturn, 'recap.ts')).toContain('direct run-state read: s.queue')
    expect(runStateReadViolations(plantedFieldSlice, 'recap.ts')).toContain('direct run-state read: night.spend')
    expect(runStateReadViolations(plantedWeekSlice, 'status.ts')).toContain('direct run-state read: value.week')
    expect(runStateReadViolations(plantedNew, 'recap.ts')).toContain('run state passed to new Set: [run]')
    expect(runStateReadViolations(plantedHelperPattern, 'recap.ts')).toContain('destructured run-state parameter: { spend }')
    expect(runStateReadViolations(plantedDefault, 'recap.ts')).toContain('direct run-state read: zz.queue')
    expect(runStateReadViolations(plantedAssignPattern, 'recap.ts')).toContain('destructured run-state read: { queue }')
    expect(runStateReadViolations(plantedGenerator, 'recap.ts')).toContain('direct run-state read: n.queue')
    expect(runStateReadViolations(plantedSeedOnly, 'recap.ts')).toContain('direct run-state read: x.when')
    expect(runStateReadViolations(plantedCallSitePattern, 'recap.ts')).toContain('destructured run-state parameter: { when }')
    expect(runStateReadViolations(plantedDaemonImport, 'status.ts')).toContain('run-state module import: ../../daemon/src/continuation.js')
    expect(runStateReadViolations(plantedStoreImport, 'status.ts')).toContain('run-state module import: @positronic/store')
    expect(runStateReadViolations(plantedGenericConstraint, 'recap.ts')).toContain('direct run-state read: held.queue')
    expect(runStateReadViolations(plantedFunctionType, 'recap.ts').some((v) => v.startsWith('run-state function type: '))).toBe(true)
    expect(runStateReadViolations(plantedFunctionAlias, 'recap.ts').some((v) => v.startsWith('run-state function type: '))).toBe(true)
    expect(runStateReadViolations(plantedMethodSignature, 'recap.ts').some((v) => v.startsWith('run-state function type: '))).toBe(true)
    expect(runStateReadViolations(plantedSameName, 'recap.ts')).toContain('direct run-state read: held.queue')
    expect(runStateReadViolations(plantedLogicalAssign, 'recap.ts')).toContain('direct run-state read: s.queue')
    expect(runStateReadViolations(plantedGenericAlias, 'recap.ts').some((v) => v.startsWith('run-state function type: '))).toBe(true)
    expect(runStateReadViolations(plantedGenericInterface, 'recap.ts').some((v) => v.startsWith('run-state function type: '))).toBe(true)
    expect(runStateReadViolations(plantedGenericSatisfies, 'recap.ts').some((v) => v.startsWith('run-state function type: '))).toBe(true)
    expect(runStateReadViolations(plantedShapeOnly, 'recap.ts')).toContain('direct run-state read: value.lane')
    expect(runStateReadViolations(plantedEveryMember, 'status.ts')).toContain('direct run-state read: value.settled')
  })
})
