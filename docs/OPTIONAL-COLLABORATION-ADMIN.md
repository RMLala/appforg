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

## Interfaces d'administration
- AppForge Studio V15 : section « Politique Cloud & utilisateurs par application » dans Licences & déblocages.
- AppForge Studio Ultimate : action « Paramètres Cloud & utilisateurs » sur chaque application.

Les deux interfaces lisent et écrivent la même configuration D1. Aucun secret n'est ajouté au code HTML.

## Runtime Workspace V3 du Worker
Le runtime serveur est implémenté dans `src/workspace.js`, routé par `src/entry.js` et structuré par les migrations `0010_workspace_collaboration.sql` et suivantes. Il fournit :
- création de l'espace et du compte propriétaire, rattachés à une licence commerciale unique ;
- comptes individuels, connexion et sessions liées à un appareil autorisé ;
- invitations à usage unique et acceptation par le collaborateur sans code de licence distinct ;
- rôles Owner, Editor et Viewer, gestion des membres et révocation des sessions ;
- journal d'audit ;
- snapshots partagés avec révision optimiste et réponse `409` en cas de conflit ;
- contrôle serveur des droits produit, licence, espace, utilisateurs et appareils.

Les tests automatisés `workspace-api.test.mjs` et `workspace-schema.test.mjs` couvrent notamment l'invitation, la connexion multi-appareils, le partage de données, les conflits de révision, les restrictions Viewer, les quotas et la révocation.

## Limite fonctionnelle côté AppForge Studio et applications clientes
**AppForge Studio V15 est une console d'administration, pas un client de travail collaboratif.** Son écran « Politique Cloud & utilisateurs » configure la politique par Product ID dans D1 ; il ne crée pas à lui seul des utilisateurs métier, des invitations ou des sessions de collaboration dans les applications clientes.

Le Worker fournit les API Workspace, mais chaque application cliente doit intégrer ses propres écrans et appels API (bootstrap Owner, login, acceptation d'invitation, gestion des membres, rôles, audit, lecture/écriture des snapshots) et adapter ses données métier au format partagé. La synchronisation générique de snapshots ne fusionne pas automatiquement les enregistrements métier, suppressions ou tombstones d'une application.

Par conséquent :
- Studio V15 : administration de la politique V3 intégrée ; runtime utilisateur Workspace non intégré dans Studio.
- Worker central : runtime Workspace présent dans le code source et couvert par tests automatisés.
- Application cliente : collaboration opérationnelle uniquement après intégration des parcours Workspace, déploiement contrôlé du Worker/migrations, activation de la politique D1 et recette réelle sur au moins deux appareils.

Ne pas présenter le simple réglage `collaboration_enabled` comme preuve d'une collaboration client déjà opérationnelle.

## Sécurité et mise en service
- Les routes d'administration produit sont protégées par `ADMIN_API_TOKEN`; les routes Workspace s'appuient sur des jetons de session et des contrôles de membership côté Worker.
- La migration est additive et n'altère aucune licence, activation ou sauvegarde existante.
- Les licences et leurs droits Cloud restent distincts du nombre d'utilisateurs.
- Les tests locaux/CI ne prouvent pas que les migrations ou le Worker sont déployés en production.
- Avant activation commerciale : vérifier la version du Worker déployée, appliquer les migrations sur le D1 cible après sauvegarde, valider les routes et réaliser une recette multi-appareils. Aucune migration D1 distante ni publication Worker n'est implicite dans cette branche.
