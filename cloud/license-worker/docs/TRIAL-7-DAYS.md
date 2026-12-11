# Essai AppForge — règle 7 jours

La configuration Worker de référence fixe `TRIAL_HOURS = "168"`, soit 7 × 24 heures.

Le Worker borne déjà la valeur à 168 heures maximum et calcule l'expiration lors de la création de la première période d'essai pour le couple produit/installation. La durée est stockée dans `trials.started_at` et `trials.expires_at`.

Important :
- La modification de configuration s'applique aux nouveaux essais créés après déploiement.
- Les essais déjà présents dans D1 conservent leur `expires_at` enregistré ; aucun prolongement rétroactif n'est effectué.
- La durée doit être testée avec une horloge contrôlée : juste avant expiration, à l'expiration et juste après.
- Cette PR ne déploie pas le Worker en production. Le déploiement doit rester une action séparée après validation des tests et des paramètres Cloudflare.
