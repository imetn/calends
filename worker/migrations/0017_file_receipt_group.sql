-- 打包收款「一图多绑」：同一次上传挂到多笔收款的几条 files 行共享一个 receipt_group，重复凭证提示把它们算作同一个逻辑凭证。
-- 只加一列与索引，不加触发器；旧版不认识这一列时照常读写（新列缺省为 NULL）。
ALTER TABLE files ADD COLUMN receipt_group TEXT;
CREATE INDEX idx_files_receipt_group ON files(receipt_group);
