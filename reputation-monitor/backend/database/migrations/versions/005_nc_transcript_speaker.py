"""NC transcript segment speaker attribution (Phase 3 — PyAnnote).

Revision ID: 005
Revises: 004
Create Date: 2026-06-12 00:00:00.000000
"""
from alembic import op
import sqlalchemy as sa

revision = "005"
down_revision = "004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "nc_transcript_segments",
        sa.Column("speaker", sa.String(32), nullable=False, server_default="'SPEAKER_00'"),
    )


def downgrade() -> None:
    op.drop_column("nc_transcript_segments", "speaker")
