
import {
	allGlobals,
	allInstanceMethods,
	allStaticMethods,
	ambiguousInstanceMethods,
	canBeArrayLiteral,
	canRewriteUndefined,
	describeType,
	globalCategories,
	globalToCategory,
	isCalled,
	isReevaluable,
	isRepeatable,
	literalCategories,
	literalIndex,
	primordials,
	resolveCategory,
	startsAStatement,
	typeCategories,
	typeGlobalName,
	voidNeedsParens,
} from 'find-primordials';

/*
 * The rewrites here and the ones the CLI applies have to agree on what is safe, and both
 * have to resolve a receiver's type to the same primordial, so both decide with the same
 * predicates rather than their own copies.
 */
export {
	allGlobals,
	allInstanceMethods,
	allStaticMethods,
	ambiguousInstanceMethods,
	canBeArrayLiteral,
	canRewriteUndefined,
	describeType,
	globalCategories,
	globalToCategory,
	isCalled,
	isReevaluable,
	isRepeatable,
	literalCategories,
	literalIndex,
	primordials,
	resolveCategory,
	startsAStatement,
	typeCategories,
	typeGlobalName,
	voidNeedsParens,
};

/**
 * An ESLint (ESTree) AST node: the loose node shape the `find-primordials` predicates
 * accept, plus the `parent` link ESLint threads onto every node. Sharing that base makes
 * a node here assignable to those predicates without narrowing.
 * @typedef {import('find-primordials').ASTNode & { parent?: ASTNode }} ASTNode
 */

/** @typedef {{ flags: number }} TSType */

/**
 * The slice of the TypeScript checker used here, described structurally so it need not
 * name `typescript` (whose type exports vary by install).
 * @typedef {object} TSChecker
 * @property {(type: TSType) => string} typeToString
 * @property {(type: TSType) => boolean} [isArrayType]
 * @property {(type: TSType) => boolean} [isTupleType]
 * @property {(node: object) => TSType} getTypeAtLocation
 */

/**
 * @typedef {object} ParserServices
 * @property {{ getTypeChecker: () => TSChecker }} [program]
 * @property {{ get: (node: ASTNode) => (object | undefined) }} [esTreeNodeToTSNodeMap]
 */

/**
 * @typedef {object} SourceCode
 * @property {ParserServices} [parserServices]
 * @property {(node: ASTNode) => string} getText
 * @property {(node: ASTNode) => Scope} [getScope]
 */

/**
 * The slice of an ESLint scope the shadowing check reads.
 * @typedef {object} Scope
 * @property {{ name: string, defs: unknown[] }[]} variables
 * @property {Scope | undefined} upper
 */

/**
 * The slice of the ESLint rule context the rules use.
 * @typedef {object} RuleContext
 * @property {SourceCode} sourceCode
 * @property {() => SourceCode} getSourceCode
 * @property {(descriptor: object) => void} report
 * @property {Record<string, unknown>[]} options
 */

/**
 * The slice of the ESLint fixer the rules use.
 * @typedef {object} RuleFixer
 * @property {(target: ASTNode, text: string) => object} replaceText
 */

/**
 * Whether a node is in module-level scope, outside any function.
 * @param {RuleContext} _context - The rule context (unused)
 * @param {ASTNode} node - The node
 * @returns {boolean}
 */
export function isModuleLevelScope(_context, node) {
	/** @type {ASTNode | undefined} */
	let current = node;
	while (current) {
		if (
			current.type === 'FunctionDeclaration'
			|| current.type === 'FunctionExpression'
			|| current.type === 'ArrowFunctionExpression'
			|| current.type === 'ClassMethod'
			|| current.type === 'MethodDefinition'
		) {
			return false;
		}
		current = current.parent;
	}
	return true;
}

/**
 * Whether a member expression accesses a primordial prototype, e.g. `Array.prototype.push`.
 * @param {ASTNode} node - The node
 * @returns {{ globalName: string, methodName: (string | null) } | null}
 */
export function isPrototypeAccess(node) {
	if (node.type !== 'MemberExpression') {
		return null;
	}

	if (
		node.object.type === 'MemberExpression'
		&& node.object.property.type === 'Identifier'
		&& node.object.property.name === 'prototype'
		&& node.object.object.type === 'Identifier'
		&& allGlobals.has(node.object.object.name)
	) {
		const globalName = node.object.object.name;
		const methodName = node.property.type === 'Identifier' ? node.property.name : null;
		return { globalName, methodName };
	}

	return null;
}

/**
 * Whether a member expression is a primordial static method or property access,
 * e.g. `Object.keys`.
 * @param {ASTNode} node - The node
 * @returns {{ category: string, globalName: string, isProperty: (boolean | undefined), methodName: string } | null}
 */
export function isStaticMethodAccess(node) {
	if (node.type !== 'MemberExpression') {
		return null;
	}

	if (
		node.object.type === 'Identifier'
		&& allGlobals.has(node.object.name)
		&& node.property.type === 'Identifier'
	) {
		const globalName = node.object.name;
		const methodName = node.property.name;

		/*
		 * A global can answer for more than one category - `Uint8Array` is a `TypedArray`
		 * and also owns the base64/hex API - so the one that owns this name is the one to
		 * report, whichever it is.
		 */
		// every name in `allGlobals` was put there by a category, so it has at least one
		const owners = /** @type {string[]} */ (globalCategories.get(globalName));
		for (let i = 0; i < owners.length; i += 1) {
			const category = owners[i];
			const isStatic = primordials[category].staticMethods.includes(methodName);
			const isStaticProp = primordials[category].staticProperties?.includes(methodName);

			if (isStatic || isStaticProp) {
				return {
					category,
					globalName,
					isProperty: isStaticProp,
					methodName,
				};
			}
		}
	}

	return null;
}

/**
 * Whether a name resolves to something a program declared, rather than to the global.
 * A parameter called `Array` is not `Array`.
 * @param {RuleContext} context - The rule context
 * @param {ASTNode} node - A node in the scope to resolve from
 * @param {string} name - The name to resolve
 * @returns {boolean}
 */
export function isShadowed(context, node, name) {
	let scope = context.sourceCode.getScope?.(node);
	while (scope) {
		const variable = scope.variables.find((v) => v.name === name);
		if (variable) {
			// a builtin sits in the global scope with nothing declaring it
			return variable.defs.length > 0;
		}
		scope = scope.upper;
	}
	return false;
}

/**
 * The value an object pattern destructures, where its position names one. A parameter's
 * shape is whatever the caller passes, and a nested pattern is reached from its outer one,
 * so neither names a source here.
 * @param {ASTNode} node - The ObjectPattern
 * @returns {ASTNode | undefined}
 */
function patternSource(node) {
	const { parent } = node;
	if (parent?.type === 'VariableDeclarator' && parent.id === node) {
		return parent.init;
	}
	if (parent?.type === 'AssignmentExpression' && parent.left === node) {
		return parent.right;
	}
	return undefined;
}

/**
 * Visit each member an object pattern destructures, as the member access it stands for:
 * `const { isArray } = Array` reaches exactly what `Array.isArray` does. The visitor gets
 * that synthesized access and the real key node to report and resolve scope from.
 * @param {ASTNode} pattern - The ObjectPattern
 * @param {(member: ASTNode, key: ASTNode) => void} visit - What to do with each
 * @returns {void}
 */
export function forEachDestructured(pattern, visit) {
	const source = patternSource(pattern);
	if (!source) {
		return;
	}

	/**
	 * @param {ASTNode} node - The pattern to walk
	 * @param {ASTNode} from - What it destructures
	 * @returns {void}
	 */
	function walk(node, from) {
		for (let i = 0; i < node.properties.length; i += 1) {
			const prop = node.properties[i];
			// a rest element takes what is left rather than naming anything, as does a computed key
			if (prop.type === 'Property' && !prop.computed && prop.key.type === 'Identifier') {
				const member = /** @type {ASTNode} */ (/** @type {unknown} */ ({
					computed: false,
					loc: prop.key.loc,
					object: from,
					parent: node.parent,
					property: prop.key,
					range: prop.key.range,
					type: 'MemberExpression',
				}));
				visit(member, prop.key);

				// `const { prototype: { push } } = Array` destructures from `Array.prototype`
				const { value } = /** @type {{ value: ASTNode }} */ (prop);
				if (value?.type === 'ObjectPattern') {
					walk(value, member);
				}
			}
		}
	}

	walk(pattern, source);
}

/**
 * Get a node's type string from ESLint's TypeScript parser services, if available.
 * @param {RuleContext} context - The rule context
 * @param {ASTNode} node - The node
 * @returns {string | null}
 */
export function getTypeFromServices(context, node) {
	const { sourceCode } = context;
	const { parserServices } = sourceCode;

	if (!parserServices?.program || !parserServices?.esTreeNodeToTSNodeMap) {
		return null;
	}
	try {
		const checker = parserServices.program.getTypeChecker();
		const tsNode = parserServices.esTreeNodeToTSNodeMap.get(node);
		if (!tsNode) {
			return null;
		}
		return describeType(checker, checker.getTypeAtLocation(tsNode));
	} catch {
		return null;
	}
}

