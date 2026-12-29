ALTER TABLE controller_backup_plan ADD COLUMN host_id integer REFERENCES hosts (id) ON DELETE SET NULL;
ALTER TABLE controller_backups ADD COLUMN host_id integer REFERENCES hosts (id) ON DELETE SET NULL;
