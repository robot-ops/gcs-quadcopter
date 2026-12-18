"""battery current/voltage persisted + flight blackbox samples

Revision ID: 8b1c9d2e4f70
Revises: 395c39b812fb
Create Date: 2026-12-18 00:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '8b1c9d2e4f70'
down_revision: Union[str, Sequence[str], None] = '395c39b812fb'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('telemetry', sa.Column('voltage', sa.Float(), nullable=True))
    op.add_column('telemetry', sa.Column('current', sa.Float(), nullable=True))
    op.add_column('telemetry', sa.Column('lq', sa.Integer(), nullable=True))

    op.add_column('flight_logs', sa.Column('min_voltage', sa.Float(), nullable=True))
    op.add_column('flight_logs', sa.Column('max_current', sa.Float(), nullable=True))
    op.add_column('flight_logs', sa.Column('sample_count', sa.Integer(), nullable=True))

    op.create_table(
        'flight_log_samples',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('flight_log_id', sa.Integer(), sa.ForeignKey('flight_logs.id'), nullable=False),
        sa.Column('timestamp', sa.DateTime(), nullable=False),
        sa.Column('latitude', sa.Float(), nullable=True),
        sa.Column('longitude', sa.Float(), nullable=True),
        sa.Column('altitude', sa.Float(), nullable=True),
        sa.Column('roll', sa.Float(), nullable=True),
        sa.Column('pitch', sa.Float(), nullable=True),
        sa.Column('yaw', sa.Float(), nullable=True),
        sa.Column('speed', sa.Float(), nullable=True),
        sa.Column('battery', sa.Float(), nullable=True),
        sa.Column('voltage', sa.Float(), nullable=True),
        sa.Column('current', sa.Float(), nullable=True),
        sa.Column('rssi', sa.Integer(), nullable=True),
        sa.Column('flight_mode', sa.String(length=24), nullable=True),
    )
    op.create_index(
        'ix_flight_log_samples_flight_log_id',
        'flight_log_samples',
        ['flight_log_id'],
    )


def downgrade() -> None:
    op.drop_index('ix_flight_log_samples_flight_log_id', table_name='flight_log_samples')
    op.drop_table('flight_log_samples')
    op.drop_column('flight_logs', 'sample_count')
    op.drop_column('flight_logs', 'max_current')
    op.drop_column('flight_logs', 'min_voltage')
    op.drop_column('telemetry', 'lq')
    op.drop_column('telemetry', 'current')
    op.drop_column('telemetry', 'voltage')
