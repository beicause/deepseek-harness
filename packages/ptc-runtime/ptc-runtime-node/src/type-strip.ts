/** Position-preserving TypeScript type erasure for runtimes without Node's stripTypeScriptTypes. */
import { createRequire } from 'node:module'
import type * as TypeScript from 'typescript'

const UNSUPPORTED_CODE = 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'
const INVALID_CODE = 'ERR_INVALID_TYPESCRIPT_SYNTAX'

function syntaxError(code: string, message: string): SyntaxError {
  const error = /* plain-error: model program syntax failures report the evaluator code. */ new SyntaxError(message)
  return Object.assign(error, { code })
}

function unsupported(message: string): SyntaxError {
  return syntaxError(UNSUPPORTED_CODE, message)
}

function isLineTerminator(character: string): boolean {
  return character === '\n' || character === '\r' || character === '\u2028' || character === '\u2029'
}

function skipTrivia(source: string, start: number): number {
  let index = start
  while (index < source.length) {
    const character = source.charAt(index)
    if (character === ' ' || character === '\t' || character === '\v' || character === '\f' || character === '\u00a0' || character === '\ufeff' || isLineTerminator(character)) {
      index++
      continue
    }
    if (character === '/' && source[index + 1] === '/') {
      index += 2
      while (index < source.length && !isLineTerminator(source.charAt(index))) index++
      continue
    }
    if (character === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      if (end === -1) return source.length
      index = end + 2
      continue
    }
    break
  }
  return index
}

function isOnlyTrivia(source: string, start: number, end: number): boolean {
  return skipTrivia(source, start) === end
}

function previousNonTrivia(source: string, character: string, before: number, rangeStart: number): number {
  let candidate = source.lastIndexOf(character, before)
  while (candidate >= rangeStart) {
    if (isOnlyTrivia(source, candidate + 1, before + 1)) return candidate
    candidate = source.lastIndexOf(character, candidate - 1)
  }
  return -1
}

/**
 * Erase erasable TypeScript syntax from a program while preserving every character position.
 * @param source - TypeScript source accepted by the selected evaluator.
 * @returns JavaScript with type-only syntax replaced by spaces and line terminators preserved.
 */
export function stripTypeScriptPreservingPositions(source: string): string {
  const ts = createRequire(import.meta.url)('typescript') as typeof TypeScript
  const diagnostics = ts.transpileModule(source, {
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).diagnostics?.filter(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error) ?? []
  const diagnostic = diagnostics[0]
  if (diagnostic !== undefined) {
    throw syntaxError(INVALID_CODE, ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
  }
  const sourceFile = ts.createSourceFile('program.ts', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS)
  const characters = source.split('')

  function blank(start: number, end: number): void {
    for (let index = Math.max(0, start); index < Math.min(characters.length, end); index++) {
      if (!isLineTerminator(characters[index] ?? '')) characters[index] = ' '
    }
  }

  function blankNode(node: TypeScript.Node): void {
    blank(node.getStart(sourceFile), node.end)
  }

  function blankFollowingComma(node: TypeScript.Node): void {
    const start = node.getStart(sourceFile)
    let end = node.end
    const after = skipTrivia(source, end)
    if (source[after] === ',') end = after + 1
    blank(start, end)
  }

  function modifiers(node: TypeScript.Node): readonly TypeScript.ModifierLike[] {
    return ts.canHaveModifiers(node) ? ts.getModifiers(node) ?? [] : []
  }

  function hasModifier(node: TypeScript.Node, kind: TypeScript.SyntaxKind): boolean {
    return modifiers(node).some(modifier => modifier.kind === kind)
  }

  function blankModifiers(node: TypeScript.Node, kinds: readonly TypeScript.SyntaxKind[]): void {
    for (const modifier of modifiers(node)) {
      if (kinds.includes(modifier.kind)) blank(modifier.getStart(sourceFile), modifier.end)
    }
  }

  function blankAngles(array: TypeScript.NodeArray<TypeScript.Node> | undefined): void {
    if (array === undefined || array.length === 0) return
    const first = array[0]
    const last = array[array.length - 1]
    if (first === undefined || last === undefined) return
    const open = previousNonTrivia(source, '<', first.getStart(sourceFile) - 1, 0)
    if (open === -1) throw syntaxError(INVALID_CODE, 'Expected type parameter list')
    let close = skipTrivia(source, last.end)
    if (source[close] === ',') close = skipTrivia(source, close + 1)
    if (source[close] !== '>') throw syntaxError(INVALID_CODE, 'Expected closing type parameter list')
    blank(open, close + 1)
  }

  function blankTypeAnnotation(type: TypeScript.TypeNode | undefined): void {
    if (type === undefined) return
    const typeStart = type.getStart(sourceFile)
    const colon = previousNonTrivia(source, ':', typeStart - 1, 0)
    if (colon === -1) throw syntaxError(INVALID_CODE, 'Expected type annotation separator')
    blank(colon, type.end)
  }

  function blankToken(token: TypeScript.Node | undefined): void {
    if (token !== undefined) blankNode(token)
  }

  const tsModifierKinds = [
    ts.SyntaxKind.ReadonlyKeyword,
    ts.SyntaxKind.PublicKeyword,
    ts.SyntaxKind.PrivateKeyword,
    ts.SyntaxKind.ProtectedKeyword,
    ts.SyntaxKind.OverrideKeyword,
  ]

  function isTypeOnlyStatement(statement: TypeScript.Statement): boolean {
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) return true
    if (ts.isModuleDeclaration(statement)) return isTypeOnlyModule(statement)
    if (ts.isEmptyStatement(statement)) return true
    if (ts.isImportDeclaration(statement)) return statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
    if (ts.isImportEqualsDeclaration(statement)) return statement.isTypeOnly
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) return true
      if (statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)) {
        return statement.exportClause.elements.every(element => element.isTypeOnly)
      }
      return false
    }
    return false
  }

  function isTypeOnlyModule(node: TypeScript.ModuleDeclaration): boolean {
    if (hasModifier(node, ts.SyntaxKind.DeclareKeyword)) return true
    const body = node.body
    if (body === undefined) return true
    if (ts.isModuleDeclaration(body)) return isTypeOnlyModule(body)
    if (!ts.isModuleBlock(body)) return false
    return body.statements.every(isTypeOnlyStatement)
  }

  function visit(node: TypeScript.Node, depth: number): void {
    // ExpressionWithTypeArguments is a TypeNode, but its type arguments are the
    // only part of an `extends` clause to erase.
    if (ts.isExpressionWithTypeArguments(node)) {
      blankAngles(node.typeArguments)
      visit(node.expression, depth)
      return
    }
    if (ts.isTypeNode(node)) return
    if (ts.isTypeParameterDeclaration(node)) return

    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) { blankNode(node); return }
    if (ts.isEnumDeclaration(node)) {
      if (hasModifier(node, ts.SyntaxKind.DeclareKeyword)) { blankNode(node); return }
      throw unsupported('TypeScript enum is not supported in strip-only mode')
    }
    if (ts.isModuleDeclaration(node)) {
      if (!hasModifier(node, ts.SyntaxKind.DeclareKeyword) && ts.isIdentifier(node.name) && (node.flags & ts.NodeFlags.Namespace) === 0) {
        throw unsupported('`module` keyword is not supported. Use `namespace` instead.')
      }
      if (isTypeOnlyModule(node)) { blankNode(node); return }
      throw unsupported('TypeScript namespace declaration is not supported in strip-only mode')
    }
    if (ts.isImportEqualsDeclaration(node)) {
      if (node.isTypeOnly) { blankNode(node); return }
      throw unsupported('TypeScript import equals declaration is not supported in strip-only mode')
    }
    if (ts.isExportAssignment(node)) {
      if (node.isExportEquals) throw unsupported('TypeScript export assignment is not supported in strip-only mode')
    }
    if (ts.isTypeAssertionExpression(node)) {
      throw unsupported('The angle-bracket syntax for type assertions, `<T>expr`, is not supported in type strip mode. Instead, use the \'as\' syntax: `expr as T`.')
    }
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      if (node.isTypeOnly) { blankFollowingComma(node); return }
    }
    if (ts.isImportDeclaration(node)) {
      if (node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) { blankNode(node); return }
    }
    if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly) { blankNode(node); return }
    }
    if (ts.isVariableStatement(node)) {
      if (hasModifier(node, ts.SyntaxKind.DeclareKeyword)) { blankNode(node); return }
    }
    if (ts.isVariableDeclaration(node)) {
      blankToken(node.exclamationToken)
      blankTypeAnnotation(node.type)
    }
    if (ts.isFunctionDeclaration(node)) {
      if (hasModifier(node, ts.SyntaxKind.DeclareKeyword) || node.body === undefined) { blankNode(node); return }
      blankAngles(node.typeParameters)
      blankTypeAnnotation(node.type)
    }
    if (ts.isFunctionExpression(node)) {
      blankAngles(node.typeParameters)
      blankTypeAnnotation(node.type)
    }
    if (ts.isArrowFunction(node)) {
      blankAngles(node.typeParameters)
      blankTypeAnnotation(node.type)
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      if (ts.isClassDeclaration(node) && hasModifier(node, ts.SyntaxKind.DeclareKeyword)) { blankNode(node); return }
      const abstractMember = node.members.some(member => hasModifier(member, ts.SyntaxKind.AbstractKeyword))
      if (!hasModifier(node, ts.SyntaxKind.AbstractKeyword) && abstractMember) {
        throw syntaxError(INVALID_CODE, 'Abstract methods can only appear within an abstract class.')
      }
      const extendsClass = node.heritageClauses?.some(clause => clause.token === ts.SyntaxKind.ExtendsKeyword) === true
      const overrideMember = node.members.some(member => hasModifier(member, ts.SyntaxKind.OverrideKeyword))
      if (!extendsClass && overrideMember) {
        throw syntaxError(INVALID_CODE, "This member cannot have an 'override' modifier because its containing class does not extend another class.")
      }
      blankModifiers(node, [ts.SyntaxKind.AbstractKeyword])
      blankAngles(node.typeParameters)
    }
    if (ts.isHeritageClause(node)) {
      if (node.token === ts.SyntaxKind.ImplementsKeyword) { blankNode(node); return }
    }
    if (ts.isPropertyDeclaration(node)) {
      if (hasModifier(node, ts.SyntaxKind.DeclareKeyword) || hasModifier(node, ts.SyntaxKind.AbstractKeyword)) { blankNode(node); return }
      blankModifiers(node, tsModifierKinds)
      blankToken(node.questionToken)
      blankToken(node.exclamationToken)
      blankTypeAnnotation(node.type)
    }
    if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
      if (hasModifier(node, ts.SyntaxKind.DeclareKeyword) || hasModifier(node, ts.SyntaxKind.AbstractKeyword) || node.body === undefined) {
        blankNode(node)
        return
      }
      blankModifiers(node, tsModifierKinds)
      if (ts.isMethodDeclaration(node)) blankToken(node.questionToken)
      blankAngles(node.typeParameters)
      blankTypeAnnotation(node.type)
    }
    if (ts.isConstructorDeclaration(node)) {
      if (node.body === undefined || hasModifier(node, ts.SyntaxKind.DeclareKeyword)) { blankNode(node); return }
      blankModifiers(node, [ts.SyntaxKind.PublicKeyword, ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword])
    }
    if (ts.isIndexSignatureDeclaration(node)) { blankNode(node); return }
    if (ts.isParameter(node)) {
      if (ts.isIdentifier(node.name) && node.name.text === 'this') { blankFollowingComma(node); return }
      if (modifiers(node).some(modifier => tsModifierKinds.includes(modifier.kind))) {
        throw unsupported('TypeScript parameter property is not supported in strip-only mode')
      }
      blankToken(node.questionToken)
      blankTypeAnnotation(node.type)
    }
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
      blank(node.expression.end, node.end)
    }
    if (ts.isNonNullExpression(node)) {
      blank(node.expression.end, node.end)
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) {
      blankAngles(node.typeArguments)
    }
    if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && ts.isVariableDeclarationList(node.initializer)
      && node.initializer.declarations.some(declaration => declaration.type !== undefined)) {
      throw syntaxError(INVALID_CODE, "The left-hand side of a 'for...of' statement cannot use a type annotation")
    }
    if (ts.isReturnStatement(node) && depth === 0) {
      throw syntaxError(INVALID_CODE, 'Return statement is not allowed here')
    }

    const functionLike = ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)
      || ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)
      || ts.isConstructorDeclaration(node)
    if (functionLike) {
      const body = node.body
      ts.forEachChild(node, (child) => { visit(child, child === body ? depth + 1 : depth) })
      return
    }
    ts.forEachChild(node, (child) => { visit(child, depth) })
  }

  visit(sourceFile, 0)
  return characters.join('')
}
