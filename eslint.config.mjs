import parser from '@typescript-eslint/parser'
import hooks from 'eslint-plugin-react-hooks'

export default [{
  files: ['App.tsx', 'src/**/*.{ts,tsx}', 'modules/clipvault-native/src/**/*.ts'],
  languageOptions: { parser },
  plugins: { 'react-hooks': hooks },
  rules: {
    'react-hooks/rules-of-hooks': 'error',
    'react-hooks/exhaustive-deps': 'warn',
  },
}]
