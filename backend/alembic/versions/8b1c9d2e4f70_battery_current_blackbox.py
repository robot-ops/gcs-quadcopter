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


def _columns(inspector, table):
    try:
        return {column["name"] for column in inspector.get_columns(table)}
    except sa.exc.NoSuchTableError:
        return set()


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)

    telemetry_columns = _columns(inspector, "telemetry")
    for name, column in (
        ("voltage", sa.Column("voltage", sa.Float(), nullable=True)),
        ("current", sa.Column("current", sa.Float(), nullable=True)),
        ("lq", sa.Column("lq", sa.Integer(), nullable=True)),
    ):
        if name not in telemetry_columns:
            op.add_column("telemetry", column)

    flight_log_columns = _columns(inspector, "flight_logs")
    for name, column in (
        ("min_voltage", sa.Column("min_voltage", sa.Float(), nullable=True)),
        ("max_current", sa.Column("max_current", sa.Float(), nullable=True)),
        ("sample_count", sa.Column("sample_count", sa.Integer(), nullable=True)),
    ):
        if name not in flight_log_columns:
            op.add_column("flight_logs", column)

    sample_columns = (
        ("id", sa.Column("id", sa.Integer(), primary_key=True)),
        ("flight_log_id", sa.Column("flight_log_id", sa.Integer(), sa.ForeignKey("flight_logs.id"), nullable=False)),
        ("timestamp", sa.Column("timestamp", sa.DateTime(), nullable=False)),
        ("latitude", sa.Column("latitude", sa.Float(), nullable=True)),
        ("longitude", sa.Column("longitude", sa.Float(), nullable=True)),
        ("altitude", sa.Column("altitude", sa.Float(), nullable=True)),
        ("roll", sa.Column("roll", sa.Float(), nullable=True)),
        ("pitch", sa.Column("pitch", sa.Float(), nullable=True)),
        ("yaw", sa.Column("yaw", sa.Float(), nullable=True)),
        ("speed", sa.Column("speed", sa.Float(), nullable=True)),
        ("battery", sa.Column("battery", sa.Float(), nullable=True)),
        ("voltage", sa.Column("voltage", sa.Float(), nullable=True)),
        ("current", sa.Column("current", sa.Float(), nullable=True)),
        ("rssi", sa.Column("rssi", sa.Integer(), nullable=True)),
        ("flight_mode", sa.Column("flight_mode", sa.String(length=24), nullable=True)),
    )

    if "flight_log_samples" not in inspector.get_table_names():
        op.create_table("flight_log_samples", *(column for _, column in sample_columns))
        op.create_index(
            "ix_flight_log_samples_flight_log_id",
            "flight_log_samples",
            ["flight_log_id"],
        )
    else:
        # The deploy seed calls Base.metadata.create_all(), which may have
        # created this table before Alembic runs. Fill in anything missing.
        existing_sample_columns = _columns(inspector, "flight_log_samples")
        for name, column in sample_columns:
            if name not in existing_sample_columns and name != "id":
                op.add_column("flight_log_samples", column)
        index_names = {index["name"] for index in inspector.get_indexes("flight_log_samples")}
        if "ix_flight_log_samples_flight_log_id" not in index_names:
            op.create_index(
                "ix_flight_log_samples_flight_log_id",
                "flight_log_samples",
                ["flight_log_id"],
            )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)

    if "flight_log_samples" in inspector.get_table_names():
        index_names = {index["name"] for index in inspector.get_indexes("flight_log_samples")}
        if "ix_flight_log_samples_flight_log_id" in index_names:
            op.drop_index("ix_flight_log_samples_flight_log_id", table_name="flight_log_samples")
        op.drop_table("flight_log_samples")

    for table, columns in (
        ("flight_logs", ("sample_count", "max_current", "min_voltage")),
        ("telemetry", ("lq", "current", "voltage")),
    ):
        existing = _columns(inspector, table)
        for name in columns:
            if name in existing:
                op.drop_column(table, name)
