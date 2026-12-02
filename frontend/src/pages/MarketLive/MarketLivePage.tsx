// src/pages/MarketLivePage.tsx
import React, { useEffect, useState } from 'react';
import { ApiService } from '../../services/apiService';
import type { MarketLiveResponse } from '../../types/api';
import { ErrorMessage } from '../../components/ErrorMessage';
import './MarketLivePage.css';

// distanceKm ya viene en km desde el back (distance-table en metros / 1000); sin decimales: "86.576 km".
const formatKm = (km: number) => `${Math.round(km).toLocaleString('es-CL')} km`;

export const MarketLivePage: React.FC = () => {
  const [data, setData] = useState<MarketLiveResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const fetchMarket = () => {
    setLoading(true);
    setError(null);
    ApiService.getMarketLive()
      .then((res) => setData(res))
      .catch((err) => {
        console.error('Error al consultar el mercado en vivo:', err);
        setError('No se pudo conectar con el mercado en vivo (cola market.{CODE}).');
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    fetchMarket();
    // Sondeo periódico opcional cada 10 segundos
    const interval = setInterval(fetchMarket, 10000);
    return () => clearInterval(interval);
  }, []);

  const activeOffers = (data?.offers || []).filter((offer) => {
    const remaining = Number(offer.remainingEnergy ?? offer.remaining_energy ?? 0);
    const status = (offer.status || 'active').toLowerCase();
    return remaining > 0 && status === 'active';
  });

  return (
    <div>
      <div className="page-header">
        <div>
          <h2 className="page-title">Mercado en Vivo (RF02)</h2>
          <p className="page-subtitle">
            Libro de ofertas activas entre ciudades. El precio efectivo incluye el costo de transporte por kWh hasta nuestro nodo.
          </p>
          {data && (
            <p className="market-meta">
              <strong>Nodo Local:</strong> {data.cityId || '—'} |{' '}
              <strong>Última sincronización:</strong>{' '}
              {data.updatedAt ? new Date(data.updatedAt).toLocaleTimeString() : '—'}
            </p>
          )}
        </div>
        <button onClick={fetchMarket} className="btn-primary">
          Refrescar Mercado
        </button>
      </div>

      {loading && !data && <div>Cargando libro de ofertas en vivo...</div>}
      {error && !loading && <ErrorMessage message={error} onRetry={fetchMarket} />}

      {data && (
        <>
          {activeOffers.length === 0 ? (
            <p className="empty-market-text">
              No hay ofertas activas en el exchange del mercado en este momento.
            </p>
          ) : (
            <table className="data-table market-table">
              <thead>
                <tr>
                  <th>Vendedor</th>
                  <th>ID Oferta</th>
                  <th>Energía Disponible</th>
                  <th>Precio Oferta</th>
                  <th>Distancia</th>
                  <th>Costo Transporte</th>
                  <th>Precio Efectivo</th>
                  <th>Estado Ruta</th>
                </tr>
              </thead>
              <tbody>
              {activeOffers.map((offer, idx) => {
                  // Nuestra propia oferta: no hay ruta hacia nosotros mismos, así que no tiene distancia,
                  // transporte ni precio efectivo, y no es una ruta penalizada.
                  const isOwn = !!data.cityId && offer.cityId === data.cityId;
                  // Penalizada solo si la ruta existe y viene deshabilitada; sin ruta, routeEnabled es null.
                  const isRouteDisabled = !isOwn && offer.routeEnabled === false;
                  const distanceKm =
                    offer.distanceKm != null ? Number(offer.distanceKm)
                    : offer.distance != null ? Number(offer.distance) / 1000
                    : null;
                  // transportCostPerKwh es la tarifa por km y kWh; el costo por kWh es distancia × tarifa,
                  // redondeado como en el back (effectivePrice = precio + round(km × tarifa, 2)).
                  const rate = offer.transportCostPerKwh != null ? Number(offer.transportCostPerKwh) : null;
                  const transportPerKwh =
                    distanceKm != null && rate != null ? Math.round(distanceKm * rate * 100) / 100 : null;
                  const rawId = offer.offerId || (offer as any).id || (offer as any).offer_id;
                  const displayId = typeof rawId === 'string' ? `${rawId.slice(0, 8)}...` : `oferta-${idx}`;
                  const remaining = Number(offer.remainingEnergy ?? offer.remaining_energy ?? 0);

                  return (
                    <tr
                      key={rawId || idx}
                      className={isRouteDisabled ? 'row-route-disabled' : ''}
                    >
                      <td>
                        <strong>{offer.cityId || '—'}</strong>
                        {offer.cityId === 'MET' && (
                          <span className="badge-met">CENTRAL</span>
                        )}
                        {isOwn && <span className="badge-own">PROPIA</span>}
                      </td>
                      <td>
                        <code>{displayId}</code>
                      </td>
                      <td>
                        <strong>{remaining.toLocaleString()}</strong> kWh
                      </td>
                      <td>{offer.pricePerEnergy != null ? `${Number(offer.pricePerEnergy).toFixed(2)} cr/kWh` : '—'}</td>
                      <td>{!isOwn && distanceKm != null ? formatKm(distanceKm) : '—'}</td>
                      <td>
                        {!isOwn && transportPerKwh != null ? (
                          <span className={isRouteDisabled ? 'penalty-rate' : ''}>
                            +{transportPerKwh.toFixed(2)} cr/kWh
                            <br />
                            <small>{rate!.toFixed(4)} cr/km·kWh</small>
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        {!isOwn && offer.effectivePrice != null ? (
                          <>
                            <strong className="effective-price-value">
                              {Number(offer.effectivePrice).toFixed(2)}
                            </strong>{' '}
                            <small>cr/kWh</small>
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        {isOwn ? (
                          <span className="status-badge badge-own-route">Propia</span>
                        ) : offer.routeEnabled === true ? (
                          <span className="status-badge badge-enabled">Habilitada</span>
                        ) : offer.routeEnabled === false ? (
                          <span className="status-badge badge-disabled">Penalizada</span>
                        ) : (
                          <span className="status-badge badge-no-route">Sin ruta</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </>
      )}
    </div>
  );
};