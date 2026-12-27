import KinkoPlugin from '../../src/main.ts';
import { FakeApp, Platform, notices } from './obsidian-stub.ts';
Object.assign(globalThis, { KinkoPlugin, FakeApp, Platform, notices });
