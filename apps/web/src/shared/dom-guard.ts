/**
 * Page translators (Safari's built-in "Translate", Google Translate) replace text nodes with
 * their own <font> wrappers. React later calls removeChild/insertBefore on the original nodes,
 * which are no longer children of that parent, and the browser throws NotFoundError
 * (WebKit: "The object can not be found here."), taking the whole app down to the error
 * boundary. The page also opts out of translation (translate="no"), but a user can still force
 * it, so these two calls ignore a node that has already been moved instead of throwing.
 * See facebook/react#11538.
 */
export function guardDomAgainstTranslation(): void {
  if (typeof Node !== "function" || !Node.prototype) return;
  const proto = Node.prototype as Node & { __kumiroGuarded?: boolean };
  if (proto.__kumiroGuarded) return;
  proto.__kumiroGuarded = true;

  const removeChild = proto.removeChild;
  proto.removeChild = function <T extends Node>(this: Node, child: T): T {
    if (child.parentNode !== this) {
      // Already detached or re-parented by a translator: removing it again is a no-op.
      if (child.parentNode) child.parentNode.removeChild(child);
      return child;
    }
    return removeChild.call(this, child) as T;
  };

  const insertBefore = proto.insertBefore;
  proto.insertBefore = function <T extends Node>(this: Node, node: T, ref: Node | null): T {
    if (ref && ref.parentNode !== this) {
      // The reference node moved; appending keeps the new node visible instead of crashing.
      return insertBefore.call(this, node, null) as T;
    }
    return insertBefore.call(this, node, ref) as T;
  };
}
