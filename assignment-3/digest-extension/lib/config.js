// Static configuration for the one-click GitHub setup.

// Your GitHub App (Device Flow on, user-token expiry off). Both values are public, not secrets.
// See README.md > "Create the GitHub App".
export const GITHUB_APP_CLIENT_ID = 'YOUR_GITHUB_APP_CLIENT_ID';
export const GITHUB_APP_SLUG = 'YOUR_GITHUB_APP_SLUG'; // from https://github.com/apps/<slug>

export const ENGINE_REPO = 'digest-engine';
export const STATE_REPO = 'digest-state';
export const ENGINE_WORKFLOW = 'digest.yml';

export const AI_PROVIDERS = {
  gemini: { label: 'Gemini', model: 'Gemini 3.5 Flash-Lite', secret: 'GEMINI_API_KEY' },
  openai: { label: 'OpenAI', model: 'GPT‑6 Luna', secret: 'OPENAI_API_KEY' },
  claude: { label: 'Claude', model: 'Claude Haiku 5.5', secret: 'ANTHROPIC_API_KEY' },
};

export function aiProvider(settings) {
  const key = settings?.aiProvider;
  return Object.hasOwn(AI_PROVIDERS, key) ? key : 'gemini';
}
