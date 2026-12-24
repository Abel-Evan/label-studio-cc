from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ('projects', '0038_projectimport_list_indexes_async'),
    ]

    operations = [
        migrations.AddField(
            model_name='project',
            name='camera_mapping_key',
            field=models.CharField(
                blank=True,
                default='',
                help_text=(
                    'Camera-mapping group key. Empty: camera mapping is disabled for this project. '
                    'Non-empty: projects sharing the same value are treated as other cameras of the same scene.'
                ),
                max_length=255,
                verbose_name='camera mapping key',
            ),
        ),
    ]
