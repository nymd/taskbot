import { OrgoError, type ComputerProvider } from '../provider-types.js';

const notImplemented = () => new OrgoError(501, 'not_implemented', 'local desktop: not implemented');

export const localDesktop: ComputerProvider = {
  workspaces: async () => {
    throw notImplemented();
  },
  createComputer: async () => {
    throw notImplemented();
  },
  getComputer: async () => {
    throw notImplemented();
  },
  start: async () => {
    throw notImplemented();
  },
  resume: async () => {
    throw notImplemented();
  },
  suspend: async () => {
    throw notImplemented();
  },
  vncPassword: async () => {
    throw notImplemented();
  },
  listScreens: async () => {
    throw notImplemented();
  },
  createScreen: async () => {
    throw notImplemented();
  },
  getScreen: async () => {
    throw notImplemented();
  },
  deleteScreen: async () => {
    throw notImplemented();
  },
  screenshot: async () => {
    throw notImplemented();
  },
  click: async () => {
    throw notImplemented();
  },
  move: async () => {
    throw notImplemented();
  },
  drag: async () => {
    throw notImplemented();
  },
  type: async () => {
    throw notImplemented();
  },
  key: async () => {
    throw notImplemented();
  },
  scroll: async () => {
    throw notImplemented();
  },
  bash: async () => {
    throw notImplemented();
  },
  exportFile: async () => {
    throw notImplemented();
  },
  vncTarget: async () => {
    throw notImplemented();
  },
};
