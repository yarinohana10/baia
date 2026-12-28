-- Sequential order numbers (1, 2, 3, ...). Existing orders keep their "BA-..." numbers,
-- so the plain numbers never collide with them; the unique index on orderNumber still guards.
CREATE SEQUENCE IF NOT EXISTS "order_number_seq" AS BIGINT START WITH 1 INCREMENT BY 1 MINVALUE 1 NO CYCLE;
