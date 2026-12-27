import type { MountKinko } from '../core/api.ts';
import { createKinkoApp } from './app.ts';

export const mountKinko: MountKinko = (root, service, host) => {
  return createKinkoApp(root, service, host);
};
