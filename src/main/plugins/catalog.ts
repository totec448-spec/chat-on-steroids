import type { PluginCatalogEntry, PluginSource } from '../../shared/plugins.js';

/** Reviewed upstream recipes; versions are pinned until an explicit update. Icons are original CoS artwork. */
export const pluginCatalog: PluginCatalogEntry[] = [
  {
    id: 'blender',
    name: 'Blender MCP',
    description: 'Create and inspect 3D scenes through the community Blender addon.',
    icon: 'blender',
    color: '#e87932',
    source: { kind: 'python', package: 'blender-mcp', version: '1.9.1', command: 'blender-mcp' },
    homepage: 'https://github.com/ahujasid/blender-mcp',
    license: 'MIT',
    fields: [],
    tools: ['get_scene_info', 'get_object_info', 'get_viewport_screenshot', 'execute_blender_code'],
    instructions: [
      'Install this plugin. CoS provides uv and Python automatically if they are missing.',
      'Then install the Blender addon: run uvx blender-mcp==1.9.1 install-addon in a terminal (needs uv on your PATH), or install addon.py from the source repository.',
      'In Blender: Preferences → Add-ons → enable Interface: MCP for Blender. Press N in the 3D viewport, open MCP for Blender, and click Start MCP Server.',
      'Restart this plugin. Ready requires tool discovery and a successful read-only scene probe.',
    ],
  },
  {
    id: 'memory',
    name: 'Knowledge Memory',
    description: 'A persistent local knowledge graph for your conversations.',
    icon: 'memory',
    color: '#9b7bd9',
    source: { kind: 'npm', package: '@modelcontextprotocol/server-memory', version: '2026.8.31' },
    homepage: 'https://github.com/modelcontextprotocol/servers/tree/main/src/memory',
    license: 'MIT / Apache-2.0; see upstream notices',
    fields: [],
    tools: ['create_entities', 'create_relations', 'add_observations', 'read_graph', 'search_nodes'],
    instructions: [
      'Install Node.js 20+ from https://nodejs.org/.',
      'Memory data survives plugin updates in a separate data directory. Uninstall removes its local data. Enable only the tools you want exposed.',
    ],
  },
  {
    id: 'playwright',
    name: 'Playwright Browser',
    description: 'Browser automation from Microsoft’s Playwright MCP server.',
    icon: 'playwright',
    color: '#45a66b',
    source: { kind: 'npm', package: '@playwright/mcp', version: '0.0.80' },
    homepage: 'https://github.com/microsoft/playwright-mcp',
    license: 'Apache-2.0',
    fields: [],
    tools: ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_fill_form', 'browser_tabs', 'browser_take_screenshot'],
    instructions: [
      'Install Node.js 20+ and Google Chrome.',
      'This integration launches its own browser. External processes have your operating-system permissions.',
    ],
  },
  {
    id: 'fetch',
    name: 'Web Fetch',
    description: 'Fetch web pages and convert their content for model consumption.',
    icon: 'fetch',
    color: '#498edb',
    // Upstream now constrains its own SDK to mcp>=1.29.0,<2.
    source: { kind: 'python', package: 'mcp-server-fetch', version: '2026.8.18', command: 'mcp-server-fetch' },
    homepage: 'https://github.com/modelcontextprotocol/servers/tree/main/src/fetch',
    license: 'MIT',
    fields: [],
    tools: ['fetch'],
    instructions: ['CoS provides uv and Python automatically if they are missing.', 'This server can make network requests as your user account.'],
  },
  {
    id: 'heygen',
    name: 'HeyGen Video',
    description: 'Create avatar videos, generate speech and translate existing videos.',
    icon: 'heygen',
    color: '#8764d8',
    source: { kind: 'remote', url: 'https://mcp.heygen.com/mcp/v1/', auth: 'oauth' },
    homepage: 'https://developers.heygen.com/mcp/overview',
    license: 'Hosted service terms',
    fields: [],
    tools: ['Create avatar videos', 'Create avatars', 'Generate speech', 'Translate videos', 'Check video progress'],
    instructions: [
      'Connect, then sign in to your HeyGen account in the browser.',
      'Available operations depend on your account and the access you approve. HeyGen service terms and usage charges apply.',
    ],
  },
  {
    id: 'recraft',
    name: 'Recraft Design',
    description: 'Create vector artwork, edit images, remove backgrounds and build reusable styles.',
    icon: 'recraft',
    color: '#ce7952',
    source: { kind: 'remote', url: 'https://mcp.recraft.ai/mcp', auth: 'oauth' },
    homepage: 'https://www.recraft.ai/docs/mcp-reference/remote-server',
    license: 'Hosted service terms',
    fields: [],
    tools: ['Generate raster and vector images', 'Vectorize images', 'Remove or replace backgrounds', 'Upscale images', 'Create custom styles'],
    instructions: [
      'Connect, then sign in to your Recraft account in the browser.',
      'This is the maintained hosted service, replacing the discontinued local MCP package. Recraft service terms and usage charges apply.',
    ],
  },
  {
    id: 'unity',
    name: 'Unity Editor',
    description: 'Create scenes, edit GameObjects and materials, and run tests in your Unity Editor.',
    icon: 'unity',
    color: '#668da0',
    source: { kind: 'python', package: 'mcpforunityserver', version: '10.2.0', command: 'mcp-for-unity', args: ['--transport', 'stdio'] },
    homepage: 'https://github.com/CoplayDev/unity-mcp',
    license: 'MIT',
    fields: [],
    tools: ['manage_scene', 'manage_gameobject', 'manage_material', 'run_tests', 'read_console'],
    instructions: [
      'Install Unity 2021.3 LTS or newer. CoS provides uv and Python automatically if they are missing.',
      'In Unity Package Manager, add https://github.com/CoplayDev/unity-mcp.git?path=/MCPForUnity#v10.2.0. Open Window → MCP for Unity and select stdio transport.',
      'Keep the Unity project open while using these tools. This community integration is maintained by Coplay/Aura and is not affiliated with Unity Technologies.',
    ],
  },
  {
    id: 'claude-mem',
    name: 'Claude-Mem',
    description: 'Local project-scoped memory backed by SQLite with progressive recall.',
    icon: 'claude-mem',
    color: '#3f8a7c',
    source: { kind: 'npm', package: 'claude-mem', version: '17.18.1', args: ['mcp'] },
    homepage: 'https://github.com/thedotmack/claude-mem',
    license: 'Apache-2.0',
    fields: [],
    tools: ['search', 'timeline', 'get_observations', 'save_memory', 'important_workflow'],
    instructions: [
      'Install Node.js 20.19+ (or 22.12+) from https://nodejs.org/ and Bun 1.2.16+ from https://bun.sh/.',
      'Memory data stays on your machine in a separate per-plugin data directory and survives plugin updates. Uninstall removes CoS-managed local data. Enable only the tools you want exposed.',
    ],
  },
];

/** Reviewed notices belong to an exact distribution, never every version of a package. */
export function reviewedPluginLicense(source: PluginSource, fallback: string): string {
  return pluginCatalog.find(recipe => recipe.source.kind === source.kind &&
    recipe.source.package === source.package && recipe.source.version === source.version &&
    (source.kind === 'npm' || source.kind === 'python'))?.license ?? fallback;
}
