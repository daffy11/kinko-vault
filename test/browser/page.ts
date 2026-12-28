import KinkoPlugin from '../../src/main.ts';
import { FakeApp, Menu, Modal, Platform, menus, notices, pickers } from './obsidian-stub.ts';
Object.assign(globalThis, { KinkoPlugin, FakeApp, Menu, Modal, Platform, menus, notices, pickers });
