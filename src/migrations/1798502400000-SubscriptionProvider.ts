import { MigrationInterface, QueryRunner, TableColumn } from 'typeorm';

export class SubscriptionProvider1798502400000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    if (await runner.hasTable('subscriptions') && !await runner.hasColumn('subscriptions', 'provider')) {
      await runner.addColumn('subscriptions', new TableColumn({ name: 'provider', type: 'varchar', isNullable: true }));
    }
  }

  async down() {
    // Keep the provider column; it is additive and compatible with existing rows.
  }
}
