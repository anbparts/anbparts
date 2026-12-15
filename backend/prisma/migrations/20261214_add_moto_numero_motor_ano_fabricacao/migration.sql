-- Numero do motor e ano de fabricacao da moto (texto "Copiar dados da moto"). "ano" segue como ano modelo.
ALTER TABLE "Moto"
  ADD COLUMN IF NOT EXISTS "numeroMotor" TEXT,
  ADD COLUMN IF NOT EXISTS "anoFabricacao" INTEGER;
