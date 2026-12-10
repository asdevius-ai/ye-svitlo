// Адреса Cloudflare Worker (заповнюється під час розгортання).
// Для локальної розробки можна підмінити: localStorage.setItem('ye-svitlo:api', 'http://localhost:8787')
export const API_BASE = localStorage.getItem('ye-svitlo:api') || 'https://ye-svitlo.WORKERS_SUBDOMAIN.workers.dev';
