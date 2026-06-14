# Luciérnagas · Karaoke (PWA)

App instalable para practicar y grabar una canción en tu propio tono, con autotune.

## Qué hace
- **Cargar canción**: subes tu MP3 (el instrumental). Se guarda en el móvil.
- **Tono**: sube o baja la canción en semitonos **sin cambiar la velocidad**.
- **Letra**: pega tu letra y se ve grande; opción de auto-scroll.
- **Autotune**: corrige la voz hacia la tonalidad mientras grabas (la tonalidad sigue al control de tono). Ajustable y se puede apagar.
- **Grabar**: graba música + voz juntas. Las grabaciones se guardan y se pueden reproducir o descargar.


## Novedades de esta versión
- **Letra sincronizada**: sube un archivo `.lrc` (letra con tiempos) y se resalta sola con la música. O usa **Sincronizar**: suena la canción y vas tocando "Marcar frase" al empezar cada verso; al guardar, queda sincronizada.
- **Voz original**: si la canción trae la voz del cantante, baja ese control para que te acompañe de fondo (o ponlo a 0 para karaoke). Funciona en canciones estéreo; en mono no se puede separar la voz.

## Subir a GitHub Pages (para gulgak)
1. Crea un repositorio nuevo, por ejemplo **Luciernagas**.
2. Sube **todos** estos archivos a la raíz del repo (no dentro de una carpeta):
   `index.html, styles.css, app.js, autotune-processor.js, tone.js,
    manifest.json, service-worker.js, icon-192.png, icon-512.png, icon-maskable-512.png`
3. En el repo: **Settings → Pages → Source: Deploy from a branch → branch `main` / `/root` → Save**.
4. En un par de minutos estará en:
   `https://gulgak.github.io/Luciernagas/`
5. Pásale ese enlace a tu primo.

## Cómo la instala tu primo en el móvil
- **Android (Chrome)**: abre el enlace → menú ⋮ → **Instalar aplicación** (o "Añadir a pantalla de inicio").
- **iPhone (Safari)**: abre el enlace → botón **Compartir** → **Añadir a pantalla de inicio**.
Queda como una app con su icono, y funciona sin conexión (la música y las grabaciones se guardan en su móvil).

## Notas importantes
- Hace falta **HTTPS** para el micrófono y el autotune. GitHub Pages ya es HTTPS, así que funciona.
- Para grabar limpio: **auriculares con cable**. Sin auriculares, el micro capta también la música por el altavoz.
- El **autotune** es una corrección casera: suave queda natural; fuerte se nota más (efecto robótico). Lo mejor es cantar cómodo en el tono bajado y dejar que el autotune pula.
- La **letra no viene incluida** (derechos de autor): se pega desde una web de letras.

## Privacidad
Todo se guarda solo en el dispositivo (IndexedDB y localStorage). No se sube nada a ningún servidor.
