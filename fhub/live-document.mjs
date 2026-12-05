export const serverOrigin = Symbol('server');
export const recoveryOrigin = Symbol('recovery');
export const liveLimit = 350000;

export function toBase64(bytes) {
  const parts = [];
  for (let index = 0; index < bytes.length; index += 8192) parts.push(String.fromCharCode(...bytes.subarray(index,index+8192)));
  return btoa(parts.join(''));
}
export const fromBase64 = (value) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
export const languageFor = (path) => ({
  js:'javascript', jsx:'javascript', mjs:'javascript', cjs:'javascript', ts:'typescript', tsx:'typescript',
  html:'html', htm:'html', css:'css', json:'json', py:'python', sql:'sql', md:'markdown', yaml:'yaml', yml:'yaml',
})[path.split('.').at(-1)?.toLowerCase()] || 'plaintext';

export function applyServer(Y, document, packet) {
  if (!packet || packet.version < document.version) return;
  if (packet.state) Y.applyUpdate(document.ydoc,fromBase64(packet.state),serverOrigin);
  for (const update of packet.updates) Y.applyUpdate(document.ydoc,fromBase64(update),serverOrigin);
  document.version = packet.version;
}

export function bindDocument(Y, monaco, room, row, packet, original, onChange) {
  const document = { row, original, version:-1, pending:[], flight:null, savedState:'', storing:Promise.resolve() };
  const doc = document.ydoc = new Y.Doc();
  const text = document.text = doc.getText('source');
  applyServer(Y,document,packet);
  const local = {};
  const undo = document.undo = new Y.UndoManager(text,{trackedOrigins:new Set([local])});
  const uri = monaco.Uri.from({scheme:'inmemory',authority:room,path:'/'+row.id+'/'+row.path});
  const model = document.model = monaco.editor.createModel(text.toString(),languageFor(row.path),uri);
  let reflecting = false;
  const reflect = (event, transaction) => {
    if (transaction.origin === local) return;
    let offset = 0;
    const edits = [];
    for (const operation of event.delta) {
      if (operation.retain) { offset += operation.retain; continue; }
      if (operation.delete) {
        const last = edits.at(-1);
        if (last && last.start === offset && last.end === offset) last.end += operation.delete;
        else edits.push({start:offset,end:offset,text:''});
        offset += operation.delete;
      } else if (typeof operation.insert === 'string') {
        const last = edits.at(-1);
        if (last && last.end === offset) last.text += operation.insert;
        else edits.push({start:offset,end:offset,text:operation.insert});
      }
    }
    reflecting = true;
    try {
      model.applyEdits(edits.map(({start,end,text:value}) => {
        const a = model.getPositionAt(start), b = model.getPositionAt(end);
        return { range:new monaco.Range(a.lineNumber,a.column,b.lineNumber,b.column), text:value };
      }));
    } finally { reflecting = false; }
  };
  text.observe(reflect);
  const subscription = model.onDidChangeContent((event) => {
    if (reflecting) return;
    doc.transact(() => {
      for (const edit of [...event.changes].sort((a,b) => b.rangeOffset-a.rangeOffset)) {
        if (edit.rangeLength) text.delete(edit.rangeOffset,edit.rangeLength);
        if (edit.text) text.insert(edit.rangeOffset,edit.text);
      }
    },local);
  });
  doc.on('update',(update,origin) => {
    if (origin === serverOrigin) return;
    document.pending.push(update);
    onChange(document);
  });
  document.dispose = () => { subscription.dispose(); text.unobserve(reflect); undo.destroy(); model.dispose(); doc.destroy(); };
  return document;
}

export function relativeCursor(Y, document, selection) {
  if (!document || !selection) return null;
  const model = document.model;
  const position = (lineNumber,column) => toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(
    document.text, model.getOffsetAt({lineNumber,column}))));
  return { document:document.row.id, path:document.row.path,
    anchor:position(selection.selectionStartLineNumber,selection.selectionStartColumn),
    focus:position(selection.positionLineNumber,selection.positionColumn) };
}

export function remoteCursor(Y, document, encoded) {
  if (typeof encoded !== 'string' || encoded.length > 200) return null;
  try {
    const position = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(fromBase64(encoded)),document.ydoc);
    return position?.type === document.text ? document.model.getPositionAt(position.index) : null;
  } catch { return null; }
}

export function pendingPayload(Y, document) {
  const packets = [...(document.flight ? [document.flight.update] : []),...document.pending];
  return packets.length ? toBase64(Y.mergeUpdates(packets)) : '';
}
