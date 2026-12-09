# Comments Server (ligero, 0 dependencias)

Microservicio HTTP para los comentarios de `joseyeste.com` usando solo módulos nativos de Node.js (`~25 MB` de RAM, sin `node_modules` ni base de datos externa).

## Seguridad antibots incluida

1. **Reto firmado HMAC + Proof-of-Work (SHA-256):** cada envío exige resolver un reto único en el navegador (`~50–150 ms`) que invalida el *nonce* tras su uso (anti-replay).
2. **Tiempo mínimo de permanencia (`MIN_DWELL_MS`):** bloquea envíos instantáneos de scripts.
3. **Campo honeypot oculto (`website`):** atrapa bots que rellenan formularios automáticamente.
4. **Rate limit por IP:** máximo `5` comentarios cada `15` minutos por IP (configurable).
5. **Control de spam y XSS:** máximo `2` enlaces por comentario, límite de caracteres y almacenamiento/renderizado en texto plano.
6. **Cloudflare Turnstile (opcional):** si defines `TURNSTILE_SECRET_KEY` en el servidor y `PUBLIC_TURNSTILE_SITE_KEY` en Astro, se valida también el token de Turnstile.

## Arranque rápido en tu servidor

### Opción A — Node.js directo (Node 18+)

```bash
cp .env.example .env
# Edita .env con CHALLENGE_SECRET y ADMIN_TOKEN seguros
node --env-file=.env server.mjs
```

*(En Node 18 sin `--env-file`, exporta las variables del `.env` antes de ejecutar `node server.mjs` o usa systemd/Docker).*

### Opción B — Docker

```bash
docker build -t joseyeste-comments .
docker run -d --name joseyeste-comments --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  --env-file .env \
  -v $(pwd)/data:/app/data \
  joseyeste-comments
```

Pon Nginx o Caddy delante haciendo `proxy_pass` hacia `127.0.0.1:8787` con HTTPS (por ejemplo `https://comments.joseyeste.com`).

## Moderación rápida por API

```bash
# Listar comentarios (status=pending o status=all)
curl -H "Authorization: Bearer TU_ADMIN_TOKEN" "https://comments.joseyeste.com/api/admin/comments?status=all"

# Aprobar (si usas MODERATION_MODE=pending)
curl -X POST -H "Authorization: Bearer TU_ADMIN_TOKEN" "https://comments.joseyeste.com/api/admin/comments/<slug>/<id>/approve"

# Borrar un comentario
curl -X DELETE -H "Authorization: Bearer TU_ADMIN_TOKEN" "https://comments.joseyeste.com/api/admin/comments/<slug>/<id>"
```
