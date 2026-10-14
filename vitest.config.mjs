// 测试运行已编译的 JS（与生产代码同一产物）
export default {
  test: {
    include: ["dist/test/**/*.test.js"],
    testTimeout: 120000,
    hookTimeout: 120000,
    pool: "forks",
    fileParallelism: false,
    reporters: ["verbose"],
  },
};
