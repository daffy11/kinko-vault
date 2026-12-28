import KinkoPlugin from '../../src/main.ts';
import { FakeApp, Menu, Platform, menus, notices } from './obsidian-stub.ts';
Object.assign(globalThis, { KinkoPlugin, FakeApp, Menu, Platform, menus, notices });
