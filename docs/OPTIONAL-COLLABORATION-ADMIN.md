# Politique Cloud et collaboration facultative — AppForge V3

## Objectif
Le Worker central conserve un modèle standard individuel par défaut. La collaboration est une option par produit : elle ne doit jamais être activée globalement pour tous les logiciels commercialisés.

## Configuration produit
La migration additive `0009_product_cloud_policies.sql` crée `product_cloud_policies` avec :
- `cloud_enabled` : autorisation Cloud au niveau produit (le droit de chaque licence reste obligatoire) ;
- `collaboration_enabled` : option de collaboration souhaitée ;
- `max_users` : plafond d'utilisateurs cible, de 1 à 100 ;
- `max_devices` : plafond produit, de 1 à 10 ;
- `workspace_enabled` : présence d'un espace partagé.

Les produits existants sont initialisés avec Cloud autorisé, collaboration désactivée, un utilisateur et espace partagé désactivé. Le plafond produit d'appareils est initialisé à 10 ; le plafond effectif reste aussi limité par `licenses.max_devices`.

## API d'administration
Après authentification avec `ADMIN_API_TOKEN` :
- `GET /admin/apps/:productId/features`
- `PUT /admin/apps/:productId/features`

Le serveur valide les identifiants, les bornes numériques et les dépendances : collaboration implique Cloud, espace partagé et au moins deux utilisateurs.

## Interfaces
- AppForge Studio V15 : section « Politique Cloud & utilisateurs par application » dans Licences & déblocages.
- AppForge Studio Ultimate : action « Paramètres Cloud & utilisateurs » sur chaque application.

Les deux interfaces lisent et écrivent la même configuration D1. Aucun secret n'est ajouté au code HTML.

## Limite fonctionnelle à respecter
Cette étape livre la configuration d'administration, pas encore le runtime collaboratif complet. Les comptes individuels, invitations, rôles serveur, membership checks, journal d'audit multi-utilisateur, changements d'entités, tombstones, idempotence et synchronisation fusionnée restent à implémenter avant d'activer la collaboration pour des clients. Le réglage `collaboration_enabled` est donc une politique préparatoire et ne doit pas être présenté comme une fonctionnalité client déjà opérationnelle.

## Sécurité et compatibilité
- Les routes sont protégées par le jeton administrateur déjà utilisé par les consoles d'administration.
- La migration est additive et n'altère aucune licence, activation ou sauvegarde existante.
- Les licences et leurs droits Cloud restent distincts du nombre d'utilisateurs.
- Aucune migration D1 distante, publication Worker ou modification de production n'est effectuée dans cette branche.
