import { createServer } from 'vite';

// Serve only on loopback. Use a test double for the authenticated services.
export async function fixtureServer() {
  const mocks = ['@/lib/api/knowledge-api', '@/services', '@/components/LoginGate', '@/lib/feedback', 'react-i18next'];
  const alias = mocks.map(find => ({ find, replacement: 'virtual:fixture' }));
  return createServer({
    configFile: false,
    server: { host: '127.0.0.1', port: 0 },
    resolve: { alias: [...alias, { find: '@', replacement: process.cwd() + '/src' }] },
    plugins: [{
      name: 'wiki-fixtures',
      resolveId(id) { if (id === 'virtual:fixture') return id; },
      load(id) {
        if (id === 'virtual:fixture') return `
          export const readAuth = () => ({user_id:'test'});
          export const useTeams = () => ({activeTeamId:'test'});
          export const useAgents = () => ({agents:[]});
          export const feedback = {notify:{error(){},success(){}}};
          export const confirmThenRun = () => {};
          export const knowledgeApi = {wiki:{}};
          export const wikiStageLabel = s => s;
          const t = s => s;
          export const useTranslation = () => ({t});
        `;
      }
    }],
    optimizeDeps: { entries: ['tests/wiki-ingest.html'], include: ['react', 'react-dom/client'] }
  });
}
if (process.argv[1]?.endsWith('wiki-fixture.mjs')) {
  const server = await fixtureServer();
  await server.listen();
  console.log(server.resolvedUrls.local[0] + 'tests/wiki-ingest.html');
}
