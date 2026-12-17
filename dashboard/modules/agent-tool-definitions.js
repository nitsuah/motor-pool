export const DEVELOPER_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'bash',
      description: 'Run a shell command inside WORKSPACE_ROOT. Returns stdout and stderr. Use for file ops, git, npm, node, etc.',
      parameters: { type: 'object', properties: { command: { type: 'string', description: 'Shell command to run.' } }, required: ['command'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file in the workspace and return its text content.',
      parameters: { type: 'object', properties: { path: { type: 'string', description: 'Relative path inside workspace.' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file in the workspace. For documents, reports, summaries, research notes, and other output artifacts, use the artifacts/ subdirectory (e.g. artifacts/report.md). Source code and configuration go in their natural project locations.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside workspace. Use artifacts/ prefix for output documents and reports.' },
          content: { type: 'string', description: 'Content to write.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and directories at a path inside the workspace.',
      parameters: { type: 'object', properties: { path: { type: 'string', description: 'Directory path (default: workspace root).', default: '' } } },
    },
  },
];

export const RESEARCH_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web via DuckDuckGo Instant Answers. Returns abstract, related topics, and direct answer if available.',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'Search query.' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_artifact',
      description: 'Save a research artifact (notes, outline, summary) to workspace/artifacts/.',
      parameters: {
        type: 'object',
        properties: {
          filename: { type: 'string', description: 'Artifact filename (e.g. "report.md").' },
          content: { type: 'string', description: 'Artifact text content.' },
        },
        required: ['filename', 'content'],
      },
    },
  },
];

export const WEBSITE_AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'discover_leads',
      description: 'Find local businesses in a location that may need a website.',
      parameters: {
        type: 'object',
        properties: {
          location: { type: 'string', description: 'City/area to search (e.g. "Austin TX").' },
          business_type: { type: 'string', description: 'Category of business (e.g. "restaurant").' },
        },
        required: ['location'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'save_website_file',
      description: 'Save a generated HTML/CSS/JS file for a client site under their slug.',
      parameters: {
        type: 'object',
        properties: {
          slug: { type: 'string', description: 'Client slug (e.g. "joes-pizza-90210").' },
          filename: { type: 'string', description: 'File to save (e.g. "index.html").' },
          content: { type: 'string', description: 'File content.' },
        },
        required: ['slug', 'filename', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_website_files',
      description: 'List saved files for a client site slug.',
      parameters: {
        type: 'object',
        properties: { slug: { type: 'string', description: 'Client slug.' } },
        required: ['slug'],
      },
    },
  },
];
