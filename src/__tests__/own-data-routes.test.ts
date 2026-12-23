import { ownDataRoutes } from './helpers/own-data';

ownDataRoutes([
  { name: 'GET nbf/business', load: async () => (await import('@/app/api/bff/nbf/business/route')).GET, publicHalf: true },
], () => ({ data: { business: null } }));
