import fs from 'node:fs';
import ts from 'typescript';
const pkg=JSON.parse(fs.readFileSync('package.json','utf8'));
// Follow the actual package entry points, not an independent list of subpaths.
const entries=Object.fromEntries(Object.entries(pkg.exports)
  .filter(([,entry])=>typeof entry.types==='string')
  .map(([subpath,entry])=>[pkg.name+(subpath==='.'?'':subpath.slice(1)),entry.types.replace(/^\.\/dist\//,'src/').replace(/\.d\.ts$/,'.ts')]));
const config=ts.readConfigFile('tsconfig.json',ts.sys.readFile);
const parsed=ts.parseJsonConfigFileContent(config.config,ts.sys,'.');
const program=ts.createProgram(Object.values(entries),parsed.options),checker=program.getTypeChecker();
const version=pkg.version;
let result='# Exported API (v'+version+')\n\nGenerated from the public entry points. `ui.css` is the stylesheet subpath.\n';
for(const [name,file] of Object.entries(entries)){
  const source=program.getSourceFile(file);
  const symbol=source&&checker.getSymbolAtLocation(source);
  if(!symbol)throw new Error('Missing public entry point: '+name+' ('+file+')');
  const exports=checker.getExportsOfModule(symbol).map(item=>{const resolved=item.flags&ts.SymbolFlags.Alias?checker.getAliasedSymbol(item):item;return {name:item.name,value:!!(resolved.flags&ts.SymbolFlags.Value)};}).sort((a,b)=>a.name.localeCompare(b.name));
  result+='\n## `'+name+'`\n\n';
  for(const value of [true,false])result+='**'+(value?'Values':'Types')+'**\n\n'+exports.filter(item=>item.value===value).map(item=>'`'+item.name+'`').join(', ')+'.\n\n';
}
result+='## Integration notes\n\n'+
  '- Core: typed room chat supports local abort, strict model selection and retry control. The OAI tunnel supports buffered bytes, negotiated SSE, multipart and pinned media jobs; see [API reference](api.md) and [wire protocol](protocol.md).\n'+
  '- Identity: the root exports peer-auth integration types; the `identity` subpath contains the full DID and signed-capability toolkit. `service-api` is a separate server-side HTTP management client.\n\n'+
  '## Settings integration notes\n\n'+
  '- `VoiceListFetcher = (provider: LlmProviderV1, options: { signal: AbortSignal }) => Promise<string[]>` (the standalone `fetchVoices` is unchanged).\n'+
  '- `LlmSettingsProps.tabs?: LlmSettingsTab[]` controls visible tabs and order; `sharingPanel?: ComponentChildren | ((ctx: LlmSettingsSharingContext) => ComponentChildren)` replaces Sharing content.\n'+
  '- `mountLlmSettings(target, props)` provides imperative `update(patch)` and `unmount()`; DOM slots receive an HTMLElement and context with optional cleanup. No Preact installation is required.\n'+
  '- Settings and HTTP / Room tabs support automatic activation with Left/Right (wraparound), Home/End, roving tabindex and ARIA panel links. See [api.md](api.md).\n';
fs.writeFileSync('docs/exports.md',result);
