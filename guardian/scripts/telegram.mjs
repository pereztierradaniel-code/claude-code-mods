// Envía por Telegram un aviso del guardián. El texto llega por stdin (ya sin claves).
// Reutiliza el bot de Dani (telegram-comun.mjs): el token nunca se muestra ni se guarda aquí.
// Si algo falla, termina en silencio.

import { enviar, leerStdin, short } from '../../../scripts/telegram-comun.mjs';

try {
  const texto = short(await leerStdin(), 900);
  if (texto) await enviar(texto);
} catch {
  // Silencio: el aviso por Telegram es opcional.
}
