import KinkoPlugin from '../../src/main.ts';
import { FakeApp, Menu, Platform, notices } from './obsidian-stub.ts';
Object.assign(globalThis, { KinkoPlugin, FakeApp, Menu, Platform, notices });
