import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'server.js', 'node_modules/**/*', '.aistudio/**/*'],
  },
  firebaseRulesPlugin.configs['flat/recommended'],
];
