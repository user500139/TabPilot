import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'extension',
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: 'Tab Pilot',
    description: '在 Chrome 侧栏用自然语言操作当前标签页',
    permissions: ['webNavigation', 'storage', 'scripting', 'sidePanel', 'debugger', 'nativeMessaging'],
    host_permissions: ['http://*/*', 'https://*/*'],
    action: { default_title: '打开 Tab Pilot' },
    key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAzenFejbOfrSHfkBvEE5EhUx0jWNCRPiwwptgxFEUUDjmWlLuyRmyZhwRMxH9monuh0T0qBvTi/6JuqafMz9qk2rsX0k0MwCtz2bOiOFF56Igbf6oZwzs4i8rdhw7DORwGkU/YxGJYSFfbErIj65BI/04fE2l0qNlWfMrHWmx3ljjIvO7F3NvpwlUmJpUAKQZjBHai4leOuGg0TPCqBTMal92CPaaP76/8RhOFGgd/exXllQ9tHc+TtGtErHKfM0GSpkapHs0e0oe/R/SvgkgDX3VlUyGCnntdptPmBTE/LDCbEPYzrxtKV2zcPMKw3j2kmdwyCc6uOqrWtIOT2lOTwIDAQAB',
  },
});
