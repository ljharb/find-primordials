
import {
	allInstanceMethods,
	forEachDestructured,
	ambiguousInstanceMethods,
	getTypeFromServices,
	isModuleLevelScope,
	isCalled,
	isPrototypeAccess,
	isReevaluable,
	isRepeatable,
	isShadowed,
	isStaticMethodAccess,
	literalCategories,
	literalIndex,
	resolveCategory,
	typeCategories,
	typeGlobalName,
} from '#/rules/utils';

/** @import { ASTNode, RuleContext, RuleFixer } from '#/rules/utils' */

const CERTAINTY_CERTAIN = 'certain';
const CERTAINTY_UNCERTAIN = 'uncertain';

/**
 * Get the autofix for an instance-method call, if any.
 * @param {ASTNode} node - The MemberExpression node
 * @param {string} methodName - The method name
 * @param {string} certainty - The certainty level
 * @param {RuleContext} context - The rule context
 * @returns {((fixer: RuleFixer) => object) | null} A fixer function, or null if not fixable
 */
function getInstanceMethodFix(node, methodName, certainty, context) {
	if (certainty !== CERTAINTY_CERTAIN) {
		return null;
	}

	const { parent } = node;
	const grandparent = parent?.parent;
	const { sourceCode } = context;

	/*
	 * push(x) in ExpressionStatement → arr[arr.length] = x
	 * The assignment names the object twice, and resolves its target - length and all -
	 * before evaluating the argument, where push evaluates the argument first. So the
	 * object has to be safe to name twice, and the argument safe to reorder.
	 */
	if (methodName === 'push'
		&& parent?.type === 'CallExpression'
		&& parent.callee === node
		&& parent.arguments.length === 1
		&& isRepeatable(node.object)
		&& isReevaluable(parent.arguments[0])
		&& grandparent?.type === 'ExpressionStatement') {
		return (fixer) => {
			const objectText = sourceCode.getText(node.object);
			const argText = sourceCode.getText(parent.arguments[0]);
			return fixer.replaceText(parent, `${objectText}[${objectText}.length] = ${argText}`);
		};
	}

	// .at(literalIndex) → arr[index] or arr[arr.length - n]
	if (methodName === 'at'
		&& parent?.type === 'CallExpression'
		&& parent.callee === node
		&& parent.arguments.length === 1) {
		const indexValue = literalIndex(parent.arguments[0]);
		// counting back from the end evaluates the object a second time, to read its length
		if (indexValue !== null && (indexValue >= 0 || isReevaluable(node.object))) {
			return (fixer) => {
				const objectText = sourceCode.getText(node.object);
				if (indexValue >= 0) {
					return fixer.replaceText(parent, `${objectText}[${indexValue}]`);
				}
				return fixer.replaceText(parent, `${objectText}[${objectText}.length - ${-indexValue}]`);
			};
		}
	}

	return null;
}

/**
 * Report a prototype access, unless it is safe module-level caching.
 * @param {RuleContext} context - The rule context
 * @param {{ globalName: string, methodName: (string | null) }} protoAccess - The prototype access info
 * @param {boolean} includeCached - Whether to report the caching too
 * @param {ASTNode} site - A real node to resolve scope from and report on
 * @returns {boolean}
 */
function handlePrototypeAccess(context, protoAccess, includeCached, site) {
	if (isShadowed(context, site, protoAccess.globalName)) {
		return true; // a local `Array` is not `Array`
	}

	const isModuleLevel = isModuleLevelScope(context, site);
	if (!includeCached && isModuleLevel) {
		return true; // Safe - reached once, at module load
	}

	context.report({
		data: {
			global: protoAccess.globalName,
			method: protoAccess.methodName,
		},
		messageId: 'prototypeAccess',
		node: site,
	});
	return true;
}

/**
 * Determine the certainty and category for an instance-method access.
 * @param {RuleContext} context - The rule context
 * @param {ASTNode} node - The MemberExpression node
 * @param {string[]} categories - The categories the method name belongs to
 * @param {boolean} isAmbiguous - Whether the name maps to more than one category
 * @returns {{ certainty: string, detectedCategory: (string | null), receiver: (string | null), skip: boolean, typed: boolean }}
 */
export function determineCertainty(context, node, categories, isAmbiguous) {
	const detectedCategory = categories.length === 1 ? categories[0] : null; // eslint-disable-line no-magic-numbers

	// a literal receiver names its own type, with no checker needed
	let typeCats = literalCategories(node.object);
	let named = null;

	if (!typeCats) {
		const typeStr = getTypeFromServices(context, node.object);
		typeCats = typeCategories(typeStr);
		named = typeGlobalName(typeStr);
	}

	if (typeCats) {
		const resolved = resolveCategory(typeCats, categories);
		if (!resolved) {
			/*
			 * The receiver's type is known, and no primordial of that type owns this name:
			 * `CharSet.test()` is not `RegExp.prototype.test`, and an iterator has no `push`.
			 */
			return {
				certainty: CERTAINTY_UNCERTAIN,
				detectedCategory,
				receiver: null,
				skip: true,
				typed: false,
			};
		}
		return {
			certainty: CERTAINTY_CERTAIN,
			detectedCategory: resolved,
			// only worth recording where it says more than the category does
			receiver: named === resolved ? null : named,
			skip: false,
			typed: true,
		};
	}

	/*
	 * With no type to go on, only a name that one category owns outright is certain. That
	 * is a claim about the name, not about the object, which is why `typed` stays false.
	 */
	return {
		certainty: isAmbiguous ? CERTAINTY_UNCERTAIN : CERTAINTY_CERTAIN,
		detectedCategory,
		receiver: null,
		skip: false,
		typed: false,
	};
}

export default {
	/**
	 * @param {RuleContext} context - The rule context
	 * @returns {object}
	 */
	create(context) {
		/** @type {Record<string, unknown>} */
		const options = context.options[0] || {}; // eslint-disable-line no-magic-numbers
		const allowUncertain = options.allowUncertain || false;
		const includeCached = /** @type {boolean} */ (options.includeCached || false);
		const ignoreNames = new Set(Array.isArray(options.ignoreNames) ? options.ignoreNames : []);
		const ignoreCategories = new Set(Array.isArray(options.ignoreCategories) ? options.ignoreCategories : []);

		/**
		 * Report an instance-method or prototype access, however it was written.
		 * @param {ASTNode} node - The access, real or synthesized from a pattern
		 * @param {ASTNode} site - A real node to resolve scope from and report on
		 * @param {boolean} fixable - Whether an autofix can apply
		 * @returns {void}
		 */
		function check(node, site, fixable) {
			// Check for prototype access: Array.prototype.push
			const protoAccess = isPrototypeAccess(node);
			if (protoAccess) {
				// Check ignore config for prototype access
				if (ignoreNames.has(protoAccess.methodName)) {
					return;
				}
				if (ignoreCategories.has(protoAccess.globalName)) {
					return;
				}
				handlePrototypeAccess(context, protoAccess, includeCached, site);
				return;
			}

			/*
			 * `Object.keys` is a static access, not `Map.prototype.keys` reached on a
			 * receiver that happens to be named `Object`.
			 */
			if (isStaticMethodAccess(node)) {
				return;
			}

			// Check for instance method access
			if (node.property.type !== 'Identifier') {
				return;
			}

			const methodName = node.property.name;

			// Check if method name is ignored
			if (ignoreNames.has(methodName)) {
				return;
			}

			const categories = allInstanceMethods.get(methodName);
			if (!categories) {
				return;
			}

			const isAmbiguous = ambiguousInstanceMethods.has(methodName);

			const result = determineCertainty(context, node, categories, isAmbiguous);
			if (result.skip) {
				return;
			}

			/*
			 * Ignore by the category the receiver resolved to, and - where nothing
			 * resolved - only once every category the name could belong to is ignored.
			 * Ignoring `Array` should not silence the `TypedArray` call that merely
			 * shares a method name with it.
			 */
			const ignored = result.detectedCategory
				? ignoreCategories.has(result.detectedCategory)
				: categories.every((cat) => ignoreCategories.has(cat));
			if (ignored) {
				return;
			}

			/*
			 * Reading `row.test` without calling it says nothing on its own: plenty of
			 * objects carry a data property that happens to be named after a method.
			 * A call at least reaches something callable, but a bare read needs the
			 * object's type to say it is a primordial - the name alone cannot.
			 */
			if (!isCalled(node, node.parent) && !result.typed) {
				return;
			}

			/*
			 * Reaching a primordial at module load gets the pristine one, whatever shape
			 * the reach takes - `$call.bind($push)` is a reach, and it is the fix.
			 */
			const isModuleLevel = isModuleLevelScope(context, site);
			if (!includeCached && isModuleLevel) {
				return; // Safe - reached once, at module load
			}

			if (result.certainty === CERTAINTY_UNCERTAIN && allowUncertain) {
				return;
			}

			const fix = fixable ? getInstanceMethodFix(node, methodName, result.certainty, context) : null;

			context.report({
				data: {
					// the type it actually is, where that says more than the category
					category: result.receiver || result.detectedCategory || categories.join('/'),
					method: methodName,
				},
				fix,
				messageId: result.certainty === CERTAINTY_CERTAIN ? 'instanceMethod' : 'instanceMethodUncertain',
				node: site,
			});
		}

		return {
			/** @param {ASTNode} node - The member expression */
			MemberExpression(node) {
				check(node, node, true);
			},
			/** @param {ASTNode} node - The object pattern */
			ObjectPattern(node) {
				/*
				 * `const { push } = Array.prototype` reaches what `Array.prototype.push`
				 * reaches. There is no call to rewrite, so no fix is offered for it.
				 */
				forEachDestructured(node, (member, key) => check(member, key, false));
			},
		};
	},
	meta: {
		docs: {
			description: 'Disallow runtime usage of primordial instance methods',
			recommended: true,
		},
		fixable: 'code',
		messages: {
			instanceMethod: 'Runtime usage of primordial instance method .{{method}}() on {{category}}',
			instanceMethodUncertain: 'Possible runtime usage of primordial instance method .{{method}}() (type uncertain)',
			prototypeAccess: 'Runtime access to {{global}}.prototype.{{method}}',
		},
		schema: [
			{
				additionalProperties: false,
				properties: {
					allowUncertain: {
						default: false,
						type: 'boolean',
					},
					ignoreCategories: {
						description: 'Categories to ignore (e.g., ["Array", "RegExp"])',
						items: { type: 'string' },
						type: 'array',
					},
					ignoreNames: {
						description: 'Method names to ignore (e.g., ["test", "push"])',
						items: { type: 'string' },
						type: 'array',
					},
					includeCached: {
						default: false,
						description: 'Report the module-level caching that is otherwise treated as the fix',
						type: 'boolean',
					},
				},
				type: 'object',
			},
		],
		type: 'problem',
	},
};
