import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: [
      'services/wallet-ledger/__tests__/**/*.test.ts',
      'services/zatca-tax/__tests__/**/*.test.ts',
      'services/hyperpay-gateway/__tests__/**/*.test.ts',
      'services/pos-sync-core/__tests__/**/*.test.ts',
      'apps/**/__tests__/**/*.test.ts',
    ],
    setupFiles: ['./services/hyperpay-gateway/__tests__/helpers/setup.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false,
  },
});
