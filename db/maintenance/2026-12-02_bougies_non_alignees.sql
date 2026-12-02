-- Nettoyage des bougies non alignées (incident collecteur du 24 au 27/11/2026).
-- ⚠ À N'EXÉCUTER QU'AVEC L'ACCORD D'YVON (CLAUDE.md : pas de DELETE sans accord).
--
-- Cause : pendant les fermetures / creux de marché, Deriv renvoyait, avec adjust_start_time, une bougie horodatée
-- au moment de la demande (ex. 08:03:18 pour une bougie H4) ; le collecteur l'enregistrait telle quelle à chaque
-- reconnexion (toutes les 5 min). Corrigé dans services/collector/collector.py ; les lectures filtrent déjà ces lignes.
--
-- Vérification avant suppression :
--   SELECT symbol, tf, count(*) FROM candles WHERE (extract(epoch FROM ts)::bigint % tf) <> 0 GROUP BY 1,2 ORDER BY 1,2;
-- Les vraies bougies alignées de ces périodes existent (construites par le collecteur à partir des ticks) : on ne perd
-- rien en supprimant les lignes non alignées.

BEGIN;
DELETE FROM candles WHERE (extract(epoch FROM ts)::bigint % tf) <> 0;
-- doit renvoyer 0 ligne :
SELECT symbol, tf, count(*) FROM candles WHERE (extract(epoch FROM ts)::bigint % tf) <> 0 GROUP BY 1,2;
COMMIT;
