-- #1389: the scope an owner's answer was given for.
--
-- A question carries, when the brain supplied it, the ACTION it asks permission for and the TARGET (and environment / scope) that action is bound to, as
-- one canonical JSON string. An applied answer may be reused automatically only for a later question whose identity and binding match exactly; a
-- question with no binding is never reused, however alike its words and options are. NULL means "unbound".
--
-- Additive and nullable: older code ignores the column, so rolling the code back is harmless.
ALTER TABLE coder_questions ADD COLUMN scope_binding TEXT;
