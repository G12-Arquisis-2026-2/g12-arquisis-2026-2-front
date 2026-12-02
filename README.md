# EnergyShark Frontend — Entrega 3

Cliente web (SPA) desarrollado con React, TypeScript y Vite para el monitoreo en tiempo real y administración autónoma del nodo de ciudad en el mercado energético P2P.

## Funcionalidades Principales (E2 + E3)

- **Actividad en Vivo vía SSE (`RF01 - E3`):** Stream en tiempo real (`LiveActivityPanel`) conectado mediante `EventSource` a `GET /events/stream`. Muestra eventos de mercado, wallet, transiciones de sagas y alertas (`alert-triggered` / `alert-resolved`) con filtros por categoría, IDs de correlación (`cycleId`, `swapId`, `idpk`), autenticación con tickets efímeros de un solo uso (`POST /events/ticket`) y reconexión automática sin pérdida de eventos (`Last-Event-ID`).
- **Historial de Ciclos (`RF01`):** Historial auditable de ciclos con oferta propia, bids enviados/recibidos, swaps ejecutados en wallet, cargos de transporte y liquidación final por desbalance (`imbalance-settlement`).
- **Mercado en Vivo (`RF02`):** Libro de ofertas activas con cálculo dinámico de precio efectivo (precio base + costo de transporte) y alerta visual de rutas deshabilitadas.
- **Administración de Estrategia (`RF04`):** Panel en caliente (`/market-strategy`) para configurar `sellPriceMultiplier`, `maxBuyEffectivePriceRatio` y `spanSeconds` sin redeploy.
- **Auditoría y Anomalías (`RF05`):** Registro paginado de duplicados (`idpk`), descartes y NACKs (`IDENTITY_MISMATCH`).
- **Experimento de Span (`RF06`):** Métricas agregadas e historial por ciclo evaluando el ahorro frente al baseline de penalización de la central.

## Variables de Entorno

Crear un archivo `.env` en la raíz del frontend (y configurarlas en el pipeline de build hacia S3):

```
VITE_API_BASE_URL=http://localhost:3000
VITE_AUTH0_DOMAIN=ejemplo
VITE_AUTH0_CLIENT_ID=ejemplo2
VITE_AUTH0_AUDIENCE=ejemplo3
# URL del feed SSE 
VITE_SSE_BASE_URL=http://ejemplo4.me
```
## Link página
[energy_shark_TK3](https://app.sofiaguerrero.me/)
