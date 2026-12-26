/* 部署时由发布流程写入公开的 Supabase URL 与 anon key。
   anon key 本来就会发送到浏览器；真正的数据保护在数据库 RPC 与权限规则中。
   这里绝不能放 service_role key、GitHub token 或任何密码私钥。 */
window.ZX_CONFIG = {
  supabaseUrl: "https://kedulsrwvrtjlncbynvo.supabase.co",
  supabaseAnonKey: "sb_publishable_Ju9CnMvgXUbjOlvtV_uJAA_MsebqdiK"
};
