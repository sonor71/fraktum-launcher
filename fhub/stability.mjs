// Retain stateful views during background refreshes. Moving the same DOM node
// through replaceChildren disconnects Monaco, focused inputs and the preview.
export function mountSection(container, children) {
  if (container.childNodes.length === children.length &&
      children.every((node, index) => node === container.childNodes[index])) return false;
  container.replaceChildren(...children);
  return true;
}

export function paintIfChanged(previous, next, paint) {
  if (previous !== next) paint();
  return next;
}
