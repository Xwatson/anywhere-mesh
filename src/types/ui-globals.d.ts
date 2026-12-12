// Minimal ambient declarations for browser globals referenced by isomorphic UI helpers
// when imported from Node-side unit tests (strict DOM types are checked by tsconfig.ui.json).
declare var document: any;
declare var indexedDB: any;
