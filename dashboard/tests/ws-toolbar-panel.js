import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const toolbar = readFileSync(new URL('../src/components/WsToolbar.jsx', import.meta.url), 'utf8');
assert.match(toolbar, /export default function WsToolbar/);
assert.match(toolbar, /ws-toolbar/);

const bottomPanel = readFileSync(new URL('../src/components/WsBottomPanel.jsx', import.meta.url), 'utf8');
assert.match(bottomPanel, /export default function WsBottomPanel/);
assert.match(bottomPanel, /ws-bottom-panel-outer/);

console.log('ws-toolbar-panel: ok');
