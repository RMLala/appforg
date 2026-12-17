# Contrôle préalable en lecture seule — AppForge Worker

Workflow : `.github/workflows/worker-readonly-preflight.yml`

## Objet

Ce workflow manuel vérifie les prérequis techniques avant toute opération de sauvegarde ou de déploiement du Worker AppForge.

## Contrôles effectués

1. Présence de `CLOUDFLARE_API_TOKEN` et `CLOUDFLARE_ACCOUNT_ID`.
2. Correspondance de l'identifiant du compte Cloudflare attendu.
3. Présence et format de `D1_BACKUP_ENCRYPTION_KEY` (64 caractères hexadécimaux, soit 32 octets), sans afficher sa valeur.
4. Présence des noms des secrets requis dans le Worker, sans lire ni afficher leurs valeurs.
5. Authentification et accès en lecture à D1 via `SELECT 1 AS preflight_ok`.
6. Consultation de l'état des migrations distantes.

## Aucune mutation de production

Ce workflow n'effectue aucune exportation D1, migration, publication du Worker, création/modification de secret, ni écriture dans les données métier. Il ne déclenche pas le workflow de déploiement.

## Exécution

GitHub → Actions → **AppForge Worker — read-only preflight** → Run workflow.

Le résultat doit être entièrement vert avant de préparer une sauvegarde chiffrée distincte. Un succès confirme les accès testés à cet instant ; il ne prouve pas à lui seul qu'une restauration a été testée.
