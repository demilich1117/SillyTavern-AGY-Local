// Both the ZIP builder and the installer use this allowlist. Never copy other
// files from a downloaded directory into a SillyTavern installation.
export const payload = [
    ...['index', 'conversation', 'reuse', 'fixed', 'learning', 'capacity', 'auxiliary', 'driver', 'kok', 'mcp', 'relay'].map(name => `plugins/agy-local/${name}.mjs`),
    ...['index.js', 'transport.js', 'history.js', 'fixed.js', 'panel.js', 'tasks.js', 'task-panel.js', 'profiles.js', 'manifest.json', 'style.css']
        .map(name => `public/scripts/extensions/third-party/agy-local/${name}`),
];
